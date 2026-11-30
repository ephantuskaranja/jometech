import { db } from '../../core/db.js';
import { audit } from '../../core/audit.js';
import { httpError } from '../../core/validate.js';

// Templates: the materials one build takes ("New tipper body"). Loaded into a purchase request,
// multiplied by how many are being built. Stores and managers keep them; anyone who asks can use them.

export const MAX_TIMES = 50;
const lineCount = (lines) => `${lines.length} line${lines.length === 1 ? '' : 's'}`;
const round3 = (n) => Math.round(n * 1000) / 1000;

export function listLists() {
  return db('material_lists as m')
    .leftJoin('users as u', 'u.id', 'm.created_by')
    .orderBy('m.name')
    .select('m.*', 'u.name as created_name',
      db('material_list_lines').where('list_id', db.ref('m.id')).count('*').as('line_count'));
}

const linesQuery = () => db('material_list_lines as l')
  .join('items as i', 'i.id', 'l.item_id')
  .orderBy(['l.list_id', 'l.sort_order'])
  .select('l.*', 'i.name as item_name', 'i.unit as item_unit', 'i.priced_by', 'i.is_active as item_active');

export async function getList(id) {
  const list = await db('material_lists').where({ id }).first();
  if (!list) return null;
  list.lines = await linesQuery().where('l.list_id', id);
  return list;
}

/** What a request's lines say they are for: "Tipper 10 Wheeler × 2" (fits the 60-character "For"). */
export const labelOf = (list, times) => {
  const tail = ` × ${times}`;
  return (list.name.length + tail.length > 60 ? `${list.name.slice(0, 59 - tail.length)}…` : list.name) + tail;
};

/** The lines for `times` builds; items no longer in use are left out. */
export function multiplied(list, times) {
  return list.lines.filter((l) => l.item_active).map((l) => ({ ...l, quantity: round3(Number(l.quantity) * times) }));
}

async function nameTaken(trx, name, exceptId = null) {
  const q = trx('material_lists').where({ name });
  if (exceptId) q.whereNot({ id: exceptId });
  return Boolean(await q.first('id'));
}
const taken = (name) => httpError(409, `There is already a template called “${name}”.`);

async function writeLines(trx, listId, lines) {
  await trx('material_list_lines').where({ list_id: listId }).delete();
  await trx('material_list_lines').insert(lines.map((l) => ({
    list_id: listId, item_id: l.item_id, quantity: l.quantity, length: l.length, width: l.width, size_unit: l.size_unit, area_sq_ft: l.area_sq_ft,
  })).map((l, i) => ({ ...l, sort_order: i + 1 })));
}

export async function createList(input, actor) {
  return db.transaction(async (trx) => {
    if (await nameTaken(trx, input.name)) throw taken(input.name);
    const [id] = await trx('material_lists').insert({ name: input.name, description: input.description, created_by: actor.user.id });
    await writeLines(trx, id, input.lines);
    await audit(trx, actor, { entity: 'material_list', id, action: 'create', summary: `${input.name}: ${lineCount(input.lines)}` });
    return id;
  });
}

export async function updateList(id, input, actor) {
  await db.transaction(async (trx) => {
    if (await nameTaken(trx, input.name, id)) throw taken(input.name);
    await trx('material_lists').where({ id }).update({ name: input.name, description: input.description });
    await writeLines(trx, id, input.lines);
    await audit(trx, actor, { entity: 'material_list', id, action: 'update', summary: `${input.name}: ${lineCount(input.lines)}` });
  });
}

/** Nothing points at a list (requests copy its lines), so it can go. */
export async function deleteList(id, actor) {
  await db.transaction(async (trx) => {
    const list = await trx('material_lists').where({ id }).first();
    await trx('material_lists').where({ id }).delete();
    await audit(trx, actor, { entity: 'material_list', id, action: 'delete', summary: list.name });
  });
}
