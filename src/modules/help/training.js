// What the printed training sheets say (Help → Training sheets): the whole flow on one page, then a
// walk-through per role. Words between ** ** are the app's own (menus, tabs, buttons); a test checks each
// one still exists, so a renamed button can't leave the sheets behind.

/** The main flow, start to end. `roles`: who does it. `loop`: where a failed step goes back to. */
export const FLOW = [
  { short: 'Arrive', title: 'The vehicle arrives', roles: ['gate'], does: 'The gate logs it in: reg, driver and why it came.', where: 'Vehicles → At the gate' },
  { short: 'Check in', title: 'Check it in', roles: ['supervisor'], does: 'Fuel, items left in it, photos. The driver signs.', where: 'Vehicles → In the workshop' },
  { short: 'Proforma', title: 'Price the work', roles: ['sales'], does: 'Write the proforma, send it, mark it accepted.', where: 'Proformas' },
  { short: 'Job', title: 'Open the job', roles: ['supervisor', 'sales'], does: 'From the accepted proforma. Give it a promised date.', where: 'Jobs' },
  { short: 'Materials', title: 'Issue materials', roles: ['storekeeper'], does: 'Stores give the job its plates and items.', where: 'Issue materials' },
  { short: 'Work', title: 'Do the work, step by step', roles: ['technician', 'supervisor'], does: 'Technicians work and take photos. The supervisor ticks each step.', where: 'Jobs' },
  { short: 'Quality', title: 'Quality check', roles: ['supervisor'], does: 'Every item passes, or the failed work is redone.', where: 'Jobs → Quality checks', loop: 'Failed?' },
  { short: 'Customer', title: 'The customer accepts', roles: ['supervisor'], does: 'They look at the work and sign.', where: 'Jobs', loop: 'Not happy?' },
  { short: 'Invoice', title: 'Invoice and payment', roles: ['manager'], does: 'Issue the invoice and record what is paid.', where: 'Invoices' },
  { short: 'Release', title: 'Release the vehicle', roles: ['supervisor'], does: 'All green on the checklist: the collector signs.', where: 'Vehicles → In the workshop' },
  { short: 'Leave', title: 'The vehicle leaves', roles: ['gate'], does: 'Check the vehicle and the person, then clear it out.', where: 'Vehicles → At the gate' },
];
export const LOOP = { to: 6, from: [7, 8] }; // steps 7 and 8 can send the work back to step 6

/** How materials reach the stores: feeds step 5. */
export const SUPPLY = [
  { title: 'Ask for materials', roles: ['supervisor', 'storekeeper'] },
  { title: 'Choose the supplier, approve', roles: ['manager'] },
  { title: 'Print and send the order', roles: ['storekeeper'] },
  { title: 'Log the supplier’s truck in', roles: ['gate'] },
  { title: 'Receive the goods into stock', roles: ['storekeeper'] },
];

/** Work that goes on beside the jobs. */
export const ALONGSIDE = [
  { title: 'Visitors', text: 'Gate signs them in, Reception taps Receive, Gate clears them out.' },
  { title: 'Attendance and pay', text: 'Supervisor confirms the days, Manager approves and pays.' },
  { title: 'Our own vehicles', text: 'Supervisor records each trip.' },
];

export const BASICS = [
  'Log in with your phone number and password, on one device at a time. Never share your password.',
  'The menu shows only what your role can do. Tabs across the top open the related lists.',
  'Save before you leave a page. Closing the app for more than 10 seconds, or 2 hours without using it, logs you out.',
  'Made a mistake? Say so early. Records are cancelled with a reason, not deleted.',
];

/** Each role: what it is for, the flow steps it does, and its walk-throughs in the order to teach them. */
export const SHEETS = {
  gate: {
    purpose: 'You record everyone and everything that comes in or goes out.',
    steps: [1, 11],
    flows: [
      { title: 'A visitor comes', where: 'Visitors', steps: [
        'Tap **Sign a visitor in**. Booked ahead? Pick them from **Expected today**.',
        'Type the name, phone, who they are seeing and why.',
        'Send them to reception, who tap **Receive**.',
        'When they leave, tap **Clear out**. From 17:00 a yellow bar counts who is still signed in.'] },
      { title: 'A customer’s vehicle arrives', where: 'Vehicles → At the gate', steps: [
        'Tap **Log a vehicle in**.',
        'Type the reg or chassis, the driver, their phone and why it came.',
        'Tap **Log it in**. It waits there until the workshop checks it in.'] },
      { title: 'A supplier brings goods', where: 'Visitors', steps: [
        'Tap **Sign a visitor in** and choose **Delivery**.',
        'Pick the order on their delivery note, or **No order** and type the supplier.',
        'Save. The driver is signed in and stores can receive the goods.'] },
      { title: 'A vehicle leaves', where: 'Vehicles → At the gate', steps: [
        'Find it under **Released to customers**.',
        'Check the reg and the person collecting against the screen.',
        'Tap **Clear out**.'] },
      { title: 'Stock or materials pass the gate', where: 'Goods received → At the gate', steps: [
        'Find the load on the list and count it.',
        'Going to the other site: **Let out**. Coming in: **Log arrival**.',
        'Materials going out for a job: **Let out**.',
        'Stock on board a vehicle going to the other site passes with the vehicle.'] },
    ],
    remember: ['Not under Released to customers? It has not been released. Keep it in and call the supervisor.', 'Visitors still signed in at midnight are cleared automatically and flagged for the morning check.', 'Choose the right site when you log in.'],
  },
  reception: {
    purpose: 'You confirm that each visitor arrived, and tell the gate who is coming.',
    steps: [],
    flows: [
      { title: 'A visitor reaches you', where: 'Visitors', steps: [
        'Find them on the list: the gate has signed them in.',
        'Tap **Receive**.',
        'Came without passing the gate? Tap **Sign a visitor in** yourself.'] },
      { title: 'Someone is expected', where: 'Visitors → Expected today', steps: [
        'Tap **Book a visitor**.',
        'Type the name, phone, date, who they are seeing and why.',
        'Save. On the day, the gate signs them in with one tap.'] },
      { title: 'A visitor goes to the other site', where: 'Visitors', steps: [
        'Tap **Send** on their row.',
        'Choose the site, who they will see, and how many people.',
        'Save. Use **Print pass** if they should carry one.',
        'The other site’s gate taps **Sign in**.'] },
    ],
    remember: ['Tap Receive only when the person is in front of you.', 'From 17:00 a yellow bar counts visitors still signed in. Anyone left at midnight is cleared automatically and flagged.', 'Choose the right site when you log in.'],
  },
  sales: {
    purpose: 'You take a customer from the first call to an accepted price and a job.',
    steps: [3, 4],
    flows: [
      { title: 'Find or add the customer', where: 'Customers', steps: [
        'Search the name, phone or reg in the top bar first.',
        'Not there? Tap **Add customer**.',
        'Add their vehicle with its reg, or its chassis number.'] },
      { title: 'Write the proforma', where: 'Proformas', steps: [
        'Tap **New proforma** and choose the customer.',
        'Add the lines: quantity, unit, and price including VAT.',
        'Save, then print it or save it as PDF.',
        'Checked it? Tap **Mark as sent and print**: the customer’s copy prints with the stamp.'] },
      { title: 'The customer answers', where: 'Proformas', steps: [
        'Yes: tap **Accepted**.',
        'Wants changes: make a **revision**. The old one is kept.',
        'No: tap **Declined** and say why.'] },
      { title: 'Open the job', where: 'Proformas', steps: [
        'On the accepted proforma, choose the job type, then tap **Start the job**.',
        'Vehicle not here yet? The job can start now and waits for it.',
        'Job already open? Use **Make proforma** on the job instead.'] },
      { title: 'Extra work is agreed later', where: 'Jobs', steps: [
        'Open the job and tap **Add extra work**.',
        'Type the work, the price, and who agreed it.',
        'It is added to the invoice.'] },
    ],
    remember: ['Stores can’t issue materials until the proforma is marked Accepted.', 'Prices always include VAT.'],
  },
  supervisor: {
    purpose: 'You run the floor: vehicles in, the work, the checks, the handover and the day’s attendance.',
    steps: [2, 4, 6, 7, 8, 10],
    flows: [
      { title: 'Check a vehicle in', where: 'Vehicles → In the workshop', steps: [
        'Tap **Check it in** on the vehicle the gate logged.',
        'Fill in the driver, fuel level and what came with it.',
        'Save, then the driver signs on the screen.',
        'Add photos of its condition.'] },
      { title: 'Run the job', where: 'Jobs', steps: [
        'Open it from the accepted proforma, or tap **New job**. Vehicle coming later? Tick **Not here yet**.',
        'Choose the job type (it must be set), and the promised date. Print the **Job card**.',
        'Move it on each time a step is done.'] },
      { title: 'Get materials', where: 'Purchasing → Requests', steps: [
        'Tap **Ask for materials**: the items, sizes, how many and for which job. No supplier needed.',
        'Tap **Send for approval**. A manager chooses the supplier. Follow it on the same list.',
        'Urgent, proforma not accepted yet? Use **Allow materials now** on the job.'] },
      { title: 'Quality check', where: 'Jobs → Quality checks', steps: [
        'Tap **Start quality check** when the job reaches that step.',
        'Mark each item Pass, Fail or N/A. Each fail needs a note.',
        'Failed? Choose the steps to redo, then check again.'] },
      { title: 'Hand over and release', where: 'Jobs, then Vehicles', steps: [
        'The customer looks at the work and signs.',
        'Once it is invoiced and paid, open its check-in.',
        'All green: check its condition lines, then the collector signs. Tap **Sign and release**, then print the delivery note.'] },
      { title: 'Attendance, each day', where: 'Staff → Attendance', steps: [
        'Tap **Import punches** and upload the clock machine’s file.',
        'Correct anyone the machine got wrong. No clock-out? Type their paid hours. Office staff who don’t clock in come marked Present: change them only if away.',
        'Stayed over an hour after closing? Tick **Approve** (… overtime) under their name only if you agreed it.',
        'Tap **Save for now** as you go, then **Save & lock for payroll** when everyone is marked (it asks first, saves, then locks; once locked, only a manager can reopen it). Sunday worked? First **Open this Sunday for work**, with the reason.'] },
      { title: 'Our own vehicles', where: 'Vehicles → Trips', steps: [
        'Tap **Record a trip** the same day.',
        'Choose the vehicle and driver. Add each place and the reason.'] },
    ],
    remember: ['Tick a step only when the work is really done.', 'Red on the release checklist means the vehicle stays, unless a manager allows it.'],
  },
  technician: {
    purpose: 'You do the work and show it in photos.',
    steps: [6],
    flows: [
      { title: 'Find your job', where: 'Jobs', steps: [
        'Open **Jobs** and tap the job you are working on.',
        'The step it is at is marked **Now**.',
        'Read the work and the instructions.'] },
      { title: 'Show your progress', where: 'Jobs', steps: [
        'Go to **Progress photos** on the job.',
        'Take a clear photo with your phone.',
        'It is kept under the step you are at.'] },
      { title: 'Finish your step', where: 'Jobs', steps: [
        'Check your own work first.',
        'Tell the supervisor it is done. They tick the step.',
        'If the quality check fails, the step comes back to be redone.'] },
    ],
    remember: ['Need materials? Tell the supervisor.', 'Hand usable offcuts back to stores.'],
  },
  storekeeper: {
    purpose: 'You keep the stock true: everything that comes in, goes out or moves is recorded.',
    steps: [5],
    flows: [
      { title: 'Give materials to a job', where: 'Issue materials', steps: [
        'Choose the job, then the items and quantities.',
        'Under **Taken by**, pick who collected them.',
        'Going off site? Tick **Leaves the site**, so the gate lets it out.',
        'Anything not used comes back as a return on the issue.'] },
      { title: 'Order goods', where: 'Purchasing → Orders', steps: [
        'Running low? Tap **Ask for materials** under Requests. Know the supplier? Tap **New order**.',
        'A manager approves. Approved orders wait under **Not sent yet**.',
        'Print the order, send it, then tap **Mark as sent**.',
        'It moves to **Sent, Waiting for goods**.'] },
      { title: 'Receive goods', where: 'Purchasing → Orders', steps: [
        'Find the truck under **At the gate**.',
        'Tap **Receive** and count everything.',
        'Type what really came, the real prices, and what you rejected.',
        'More than ordered? Say why. Keep the extra aside until a manager approves it.'] },
      { title: 'Offcuts and bending', where: 'Stock', steps: [
        'Usable piece left? Tap **Record offcuts** and choose the job.',
        'Plates going to be bent? Tap **Send to bending**.',
        'When they return, record **What came back**.'] },
      { title: 'Send stock to the other site', where: 'Stock → Transfers', steps: [
        'Tap **Send stock**: the items, and how they go. **Our vehicle** records its trip for you.',
        'Both gates log the load, out and in.',
        'The other store receives it line by line.'] },
      { title: 'Count the stock', where: 'Stock → Counts', steps: [
        'Start a count and print the sheet.',
        'Type what you counted and look at the differences.',
        'Post it. A manager approves the differences.'] },
    ],
    remember: ['Nothing leaves the store without being recorded first.', 'A greyed out job has no accepted proforma yet. Ask Sales or the supervisor.'],
  },
  manager: {
    purpose: 'You approve, handle the money and watch the numbers at every site.',
    steps: [9],
    flows: [
      { title: 'Start of each day', where: 'Dashboard', steps: [
        'Read **Needs attention**: red is late or short, amber is waiting.',
        'Tap a line to see its items, then tap one to open it.',
        'Switch site at the top right.'] },
      { title: 'Approve a request for materials', where: 'Purchasing → Requests', steps: [
        'Open it and tap **Choose supplier and approve**.',
        'Choose one supplier for everything. Tap **Change** only on items bought elsewhere.',
        'Tap **Review**, check who gets what, then approve. The orders are made for you.'] },
      { title: 'Approve the rest', where: 'Purchasing, Stock', steps: [
        'Orders written by stores: check the items and prices, then approve or send back.',
        'Stock adjustments and count differences: approve or reject with a reason.',
        'More delivered than ordered: on the goods received note, **Approve into stock** or **Refuse**.'] },
      { title: 'Invoice a job', where: 'Invoices', steps: [
        'Make the invoice on the job. Its lines come from the proforma and extra work.',
        'Check the draft, then issue it. Issuing locks it.',
        'Add the KRA eTIMS number if needed.'] },
      { title: 'Record a payment', where: 'Jobs', steps: [
        'On the job, record cash, M-Pesa, bank or cheque.',
        'Wrong entry? Void it with a reason.',
        'Vehicle may go before paying? **Allow release** with a reason.'] },
      { title: 'Payroll, each week', where: 'Staff → Payroll', steps: [
        'Once every site’s days are confirmed, prepare the week: one payroll for all sites. Paid hours × hourly rate (a full Saturday or Sunday pays a full day; part of one, its share), less late penalties, plus approved overtime (**Pay rules**).',
        'Add advances and allowances.',
        'The supervisor checks the days. Then approve, pay and close.',
        'A day on a prepared payroll reopens only with a reason; once it is confirmed again, tap **Work it out again**. Christmas and other closed days (Settings → Closed days) aren’t paid, and payroll doesn’t wait for them.'] },
      { title: 'Costs and reports', where: 'Reports', steps: [
        'Enter fuel, rent, power and repairs as they are paid: **Running costs**, then **Add a cost**.',
        'Open **Summary** for the period, and **Job costing** for profit per job.',
        'Print a report, or download it as Excel.'] },
    ],
    remember: ['Every approval carries your name and the time.', 'Reopening or cancelling always needs a reason.'],
  },
  admin: {
    purpose: 'You do what a manager does, and you set the system up for everyone.',
    steps: [9],
    flows: [
      { title: 'Add a person', where: 'System → Users', steps: [
        'Tap **Add user**: name, phone, role and sites.',
        'Give them the temporary password. It is shown once.',
        'They choose their own at first login.'] },
      { title: 'Forgotten password, or leaving', where: 'System → Users', steps: [
        'Forgotten: open the person and tap **Reset password**.',
        'Leaving: switch them off the same day. Their history stays.'] },
      { title: 'Set up the workshop', where: 'System → Settings', steps: [
        '**Sites**: name, address and phone of each site.',
        '**Job types & steps**: the steps each kind of job goes through.',
        '**Quality checklist**: what a quality check looks at.',
        '**Closed days**: days nobody works.'] },
      { title: 'Train the team', where: 'Help', steps: [
        'Print each person’s sheet under **Training sheets**.',
        'Let them do each task once while you watch, then tick it.',
        'The **User guide** has the full detail.'] },
    ],
    remember: ['Also learn the Manager sheet: admins can do all of it.', 'Keep at least two admins. One login per person, never shared.'],
  },
  sysadmin: {
    purpose: 'One protected account: everything an admin does, plus roles, imports and backups.',
    steps: [],
    flows: [
      { title: 'Change what a role can do', where: 'System → Users → Roles', steps: [
        'Open the role and tick what it may do.',
        'Save. It applies from each person’s next page.',
        '**Back to the starting set** undoes your changes.'] },
      { title: 'Load existing records', where: 'System → Data → Import', steps: [
        'Download the Excel template and fill it in.',
        'Upload it and read the preview: every row is checked.',
        'Fix what is wrong, then import.'] },
      { title: 'Keep backups', where: 'System → Data → Backups', steps: [
        'A database backup runs every night at 01:00.',
        'Tap **Back up now** before any big change.',
        'Download one regularly and keep it off the server.'] },
    ],
    remember: ['Also learn the Admin and Manager sheets.', 'Nobody in the app can reset this password. The steps are in the User guide.'],
  },
};
