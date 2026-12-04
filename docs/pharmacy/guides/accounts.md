# Accounts

## What this screen is for

Accounts is a list of shortcuts for checking the shop's books. Use it to find reports,
look up an entry, check unpaid bills, or review recorded cheques and tax records.

Open `/pharmacy/accounts` on your pharmacy's site. Look for **Statements**,
**Ledger controls**, and **Payables, cheques and tax**. Use your browser's
Back button to return to the list after opening a shortcut.

![The Accounts page with all three groups of shortcuts](img/accounts-overview.png)

## Who can use it

Use your own shop sign-in. Seeing a shortcut does not mean you can open the report
behind it. The owner or a shop administrator who handles the books can check which
pages and branches you should use. A cashier can see the list but may be stopped
when opening a report. If you are stopped, ask the owner to review your access.
Do not use someone else's sign-in.

## Five things you can do here

### 1. Check money coming in and going out

1. Under **Statements**, select **Classified cash-flow projection**. The next
   page is called **Cash flow**.
2. Pick the **Active branch**. Set **From** to the first day to include. Set
   **To, exclusive** to the day after the last day to include.
3. Select **Show cash flow**. Check **Opening and closing cash** and **Cash
   movements**. Use the figures for the currency shown. Money moved between
   the shop's own cash and bank accounts is not counted as money earned or spent.

### 2. Check what the shop has and owes

1. Under **Statements**, select **Balance sheet**.
2. Set **As of**. The report stops at the start of that day. To include Monday's
   entries, choose Tuesday.
3. Select **Read balance sheet**. Check **Assets** for what the branch has and
   **Liabilities** for what it owes. If you need a different branch, open
   **Finance**, choose the **Branch**, and select **Switch branch**. Then
   select **Balance sheet**. The Accounts shortcut has no branch picker.

![The balance sheet for a sample branch with one unpaid shop bill](img/accounts-balance-sheet.png)

### 3. Record a shop expense bill and check what is still owed

1. Under **Payables, cheques and tax**, select **Supplier expense invoice aging**.
2. Pick the **Branch** and set **As of** to the day you want to check. It includes
   that whole day. Leave **Payee (optional)** blank to see all suppliers. Select
   **Show aging**.
3. Check **Open invoices** and **Outstanding by age**. Check **Due-bill
   reminders** for late bills and bills due within the next seven days. If you need
   a copy and **Export aging CSV** is shown, select it to download the list.
4. To record a bill for a shop expense such as electricity, go to **Record a
   supplier expense invoice**. Copy the **Payee**, **Payee's invoice number**,
   **Invoice date**, **Due date**, **Currency**, and **Amount** from the bill.
   Add **Our reference**, **What it was for**, and **Evidence reference** so the
   owner can find the bill again.
5. Select **Record invoice** once. Wait for the saved message. Select **Show
   aging** again and check for the bill under **Open invoices**. Make sure the
   day and any payee filter include it.

![A sample shop bill in the open invoices list](img/accounts-supplier-bills.png)

### 4. Check when recorded cheques are due

1. Under **Payables, cheques and tax**, select **Recorded cheque maturity**.
   The next page is called **Cheques due**.
2. Pick a branch under **Authorized active branch**. Select **Show cheques**.
3. Check **Due date**, **Reference**, **Status**, and **Recorded amount** if
   rows appear. The list shows recent records only. Check the shop's own cheque
   records if a cheque or due date is missing.

![The Cheques due page after selecting a sample branch](img/accounts-cheques.png)

### 5. Find one entry in the books

1. Under **Ledger controls**, select **Journal entry lookup**.
2. Pick the **Branch**. Paste the **Journal entry ID**, not the supplier's bill
   number. Ask whoever keeps the books for the ID if you do not have it.
3. Set **From date**, **From time**, **Until date**, and **Until time (not
   included)**. Use the shop's clock. Make sure the entry falls before the
   end you choose. The search can cover up to 92 days.
4. Select **Look up exact entry**. Check the entry and the amounts for the
   branch you chose. It does not show the other branches' parts of an entry.
   For PKR, `125000` in **Amount (minor)** means 1,250 rupees.

## What the messages mean

| What you see                                                                                                          | What to do                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Choose a branch**                                                                                                   | Nothing has been read yet. Pick your branch, then select **Show aging** or **Show cheques**.                                                                 |
| **Request needs attention**                                                                                           | On the bills page, choose one branch and a day no later than today. Select **Show aging** again.                                                             |
| **Invoice … recorded and posted to accounts payable.**                                                                | The bill was saved as money owed. Check **Open invoices** before doing anything else. Do not enter it again.                                                 |
| **Enter an amount above 0 and at most 9,999,999.99, with up to two decimals.**                                        | Check the bill. Enter a positive amount within that limit, using no more than two digits after the decimal point. Try again.                                 |
| **Nothing outstanding**                                                                                               | No bills matched that branch, day and payee. Clear the payee filter or check the date and branch before relying on this.                                     |
| **Too many invoices to total**                                                                                        | The page will not show a partial total. Use one payee or an earlier day, then select **Show aging**.                                                         |
| **No posted balances**, or **No cash movements were found for these dates**                                           | Check the branch and dates. A blank report does not prove there was no activity. Some work may not be in the books yet.                                      |
| **Posted equation gap** or **Classification incomplete**                                                              | Do not rely on the balance sheet total yet. Show the owner the report, its date, and the branch you were checking.                                           |
| **No recorded cheques in this read** or **Unknown recorded due date**                                                 | The recent list found no cheques, or the cheque has no usable date. Check the original records. Do not guess.                                                |
| **No journal entry was found in this exact branch and window.**                                                       | Check the entry ID, branch, dates, and times. Try again with the end time after the entry.                                                                   |
| **The journal lookup is unavailable. Retry; no stale details are shown.**                                             | Try **Look up exact entry** again once. If it still fails, tell the owner.                                                                                   |
| **Report unavailable**, **Balance sheet unavailable**, **Aging unavailable**, or **Financial report access required** | Read the line below the message. Correct the dates if it asks you to. If it says you cannot open the report, ask the owner to check your sign-in and branch. |
| **Projection unavailable**, **Aging could not be loaded**, or **Cheques could not load**                              | Check the details below the message. If the page could not load, try again once. If it still fails, tell the owner. Do not treat missing figures as zero.    |

## What to do when something goes wrong

1. Check the branch, dates, and any payee filter. Read the message before trying
   again.
2. If you were saving a bill and are not sure it saved, look for the reference you entered in the
   **Reference** column under **Open invoices**. Do not enter a second copy.
3. If you saved the wrong bill or payment, tell the owner. Give them the
   reference from the screen and the original bill. A saved invoice cannot be
   edited. The owner can check whether it can be reversed.
4. If a page still does not work, tell the owner the shortcut you chose, the
   branch and dates, and the exact message. Keep the shop's financial details
   inside the shop.

## What this screen cannot do

- The Accounts list itself does not change any records. Each shortcut opens
  a separate page.
- The reports only use entries already in the books. They cannot confirm what
  is missing, what the bank holds right now, or what tax you must file.
- Showing an unpaid bill, making a payment draft, or viewing a cheque does not
  send money, pay a supplier, or clear a cheque.
- The expense bill page is for things such as electricity, not stock purchases.

## Problems found

- **The Profit and loss button does not run a new report.** On Accounts, select
  **Profit and loss**. Change **From** or **To, exclusive**, then select
  **Read profit and loss**. The dates on the screen change, but the report does
  not refresh to use them. Do not use the old figures for the new dates.
- **Balance sheet does not show a branch picker from Accounts.** In a shop
  with two active branches, open Accounts and select **Balance sheet**. The
  page shows the date but not a way to choose the branch. To choose a branch,
  start in **Finance** instead.
- **The top bar does not take you back to this list.** On Accounts, select
  **Finance** in the top bar. It opens the **Finance** page, not the Accounts
  list. Use your browser's Back button or reopen `/pharmacy/accounts`.
- **The payment draft points the wrong way.** Open **Supplier expense
  invoice aging**. Choose a branch and day with an open bill and select
  **Show aging**. In **Payment draft**, the note says to record each payment
  above. **Record a payment** is farther down the page, not above the draft.
- **Four shortcuts open pages with different headings.** From Accounts,
  select each shortcut and check its heading. **Classified cash-flow
  projection** opens **Cash flow**, **Journal evidence export** opens
  **Download account entries**, **Account activity bridge** opens **Account
  activity**, and **Recorded cheque maturity** opens **Cheques due**.
