# Pharmacy finance

## What this screen is for

Select **Finance** in the top menu (`/pharmacy/finance`). Use it to see what has been recorded for a branch, record money already paid or received, and check it against a bank statement. The owner can also close a date range and record tax settings that the accountant has approved.

You may also see settings for wallet payments, reminders, discounts and when the shop day ends. Ask the owner before changing those.

The pictures show a sample shop. Use your own branch, dates and records.

![Finance at Sample Pharmacy, with the Balance sheet link and statement dates](img/finance-overview.png)

## Who can use it

The owner or a shop administrator with finance access can open this page. Some administrators can only look. Ask the owner if a button is greyed out or if you cannot open the page. The owner may also need to set up report access before you can see the figures at the top. Use your own sign-in.

## Five things to do here

### 1. Pick a branch and read its figures

1. Scroll to **Working branch**. Pick the shop in **Branch** and select **Switch branch**. Picking a name on its own does not change the branch.
2. Find **Ledger reports**. In **Period start**, enter the first day you want. In **Period end**, enter the day after the last day you want. The end date itself is not included. Use a range of 1 to 92 days.
3. Select **Apply ledger filters**. This also changes the dates in **Journals and financial statements**. Use these filters for changing dates because **Read statements** does not apply them.
4. Check the dates and branch before using the totals. **Balance sheet** opens a separate page for this branch. **Compare periods** in **Gross-margin comparison** compares your dates with the same number of days just before them.

![Working branch selector and Switch branch button](img/finance-working-branch.png)

### 2. Record money paid or received

1. In **Record money movement**, pick what happened under **Workflow**. For a shop electricity bill that has already been paid, choose **Expense**.
2. Fill in **Reference**, **Amount (PKR)** and **Posting date**. Enter a positive amount, such as `1250.00`, with no commas. Check the date instead of leaving it on today by habit.
3. Set **Pay from / receive into** to **Bank** or **Cash / petty cash**, as appropriate. Add the name of the person or business in **Counterparty name**. Include a bank reference, cheque details or a short note if they apply.
4. Select **Post transaction** once. In **Recent transactions**, check that the reference appears with **Posted**.
5. If you made a mistake and your owner approves the correction, find the original row. Enter a **Reversal reason** and select **Reverse**. Check that the row says **Reversed** before recording a replacement. If the row has no **Reverse** button, follow its note or ask the owner.

![Record money movement form, with the Post transaction button](img/finance-record-money.png)

### 3. Match a bank statement line

1. In **Bank reconciliation**, copy the **Statement reference**, **Line reference**, **Booked date**, **Amount (PKR)** and **Bank description** from the statement. Use a minus sign for money out, such as `-1250.00`.
2. Select **Add statement line**. Make sure the matching payment or receipt shows as **Posted** in **Recent transactions**.
3. Choose the **Unmatched bank line** and the **Posted transaction**. Compare the references and amounts with the statement. Enter a positive **Amount to match**, such as `1250.00`.
4. Select **Match selected records**. Check for the success message. A fully matched line drops out of the list.

![Bank reconciliation showing the sample bank line and the matching expense](img/finance-bank-match.png)

### 4. Stop new entries for a finished period

1. Check the branch. Ask the owner to confirm the books are ready to close.
2. In **Close accounting period**, fill in **Period starts** and **Period ends (exclusive)**. To close all of September, enter September 1 and October 1. October 1 is not closed.
3. Select **Close period**. Check that the range says **Closed**. New postings dated inside that range will be blocked.
4. Reopen only with the owner's approval. On the closed range, fill in **Reason for controlled reopen** and select **Reopen**. Check that the range says **Reopened** before making the correction.

![Closed September period with the reason box and Reopen button](img/finance-closed-period.png)

### 5. Put approved tax settings on record

1. Ask the owner for the accountant's approved details and check the branch. Do not guess a code or a rate.
2. In **Publish tax profile**, enter **Profile name**, **Accountant approval reference** and **Effective from**. Fill in **Effective to (optional)** only if the approval gives an end date.
3. Copy the two approved codes into **Medicine PCT / HS code** and **Front-shop PCT / HS code**. Enter the approved **Rate (0–1)** as a decimal. For example, 18% is `0.18`. In **Price mode**, choose whether prices already include the tax. Leave **SRO reference (always provisional)** blank unless the accountant gives you one and confirms how it can be used.
4. Select **Publish approved version**. Check the version, name and start date under the form. To look up past versions, select **Review recorded tax profile versions**.

![Published sample tax version below the tax form](img/finance-tax-profile.png)

## What the messages mean

| What you see                                                                                  | What to do                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Transaction posted and journal balanced.**                                                  | The entry was saved. Check the reference and amount in **Recent transactions**.                                                                                                                       |
| **Reversal posted. The original entry remains in the audit trail.**                           | The original is still visible. Check that it says **Reversed**.                                                                                                                                       |
| **Bank statement line added for matching.**                                                   | The line was saved but has not been matched. Choose it under **Unmatched bank line**.                                                                                                                 |
| **Bank line matched to the selected transaction.**                                            | The link was saved. Do not enter the same statement line again.                                                                                                                                       |
| **POS tenders grouped into a settlement batch.**                                              | The selected till receipts were grouped. This does not mean the bank has paid.                                                                                                                        |
| **Statement matched to POS settlement receipts.**                                             | The bank or wallet line was linked to the group of till receipts. Check the matched amount beside the group.                                                                                          |
| **Period closed. Posting into that range is now blocked.**                                    | Check the dates. If a correction is needed, ask the owner before reopening.                                                                                                                           |
| **Period reopened with approval evidence.**                                                   | The range is open again and the reason was saved. Make only the agreed correction.                                                                                                                    |
| **Approved tax profile version published.**                                                   | Check the saved version and start date against the accountant's approval.                                                                                                                             |
| **Permission required**, **Finance access required** or **View-only finance access**          | Ask the owner. Do not use someone else's sign-in. If only the reports are blocked, ask the owner to check report access too.                                                                          |
| **Create an active branch first**                                                             | Ask the owner to finish setting up a branch.                                                                                                                                                          |
| **Finance could not load**                                                                    | Select **Try again** if shown. Otherwise reload the page. Tell the owner if it still fails.                                                                                                           |
| **The finance action could not be completed. Review the fields and try again.**               | Check the branch, required fields, dates and amounts. A date may be closed, or a bank line may already be fully matched. Check the records before retrying.                                           |
| A message asks for a valid amount                                                             | Use digits and no more than two decimal places. Use a positive amount for posting or matching. Use a minus sign only for money out on a statement line.                                               |
| **Statements could not be read**, **Ledger report unavailable** or **Comparison unavailable** | Check the dates and use a range of 1 to 92 days. Select **Apply ledger filters** to reload the statements and the other reports above the branch picker. For the comparison, use **Compare periods**. |
| A report says **Unknown**, **Not recorded**, or that no entries match                         | The report lacks records for that view. Check the branch and dates. Do not treat missing figures as zero.                                                                                             |
| **No unsettled electronic POS tenders.**                                                      | There are no eligible till receipts to group in that branch right now. Check the branch before looking elsewhere.                                                                                     |
| **No transactions yet.**                                                                      | No recent money entries are listed for this branch. Check the branch before adding one.                                                                                                               |
| **Add a statement line and post a transaction before matching.**                              | You need both records before the match controls appear. If either is missing, check the branch and add only what has not already been recorded.                                                       |
| **No closed periods yet.**                                                                    | No date ranges have been closed for this branch. Leave them open unless the owner asks you to close one.                                                                                              |
| **No tax profile is active.**                                                                 | Ask the owner and accountant to check the approved settings before taxable sales.                                                                                                                     |

## What to do when something goes wrong

- Start with **Working branch**. Check the shop name and the date range. For reports, the end date is not included.
- If the page froze after you selected a save button, check the list or status before trying again. Do not enter the same payment twice.
- If the amount is wrong, do not make a second entry to hide it. Ask the owner about reversing the first one.
- If you still need help, tell the owner the branch, date, reference, button you selected and the exact message. Do not send passwords, patient details or a full bank statement.

## What this screen cannot do

- It records money movements. It does not send money, cash a cheque or fetch a bank statement for you. You cannot pick a supplier invoice to pay off from the money entry form.
- It does not ring up a sale or replace the till. A till repayment on a customer's shop account cannot be reversed here. A supplier invoice payment has to be reversed from the invoice so its balance stays right.
- It does not fill in missing costs, show how long individual bills are overdue, or prove that every sale or payment has been entered. **True profit** does not show what the shop kept after all expenses.
- It does not check that a tax rate is lawful or file a tax return. Use the accountant's approved details.

## Problems found

1. **Read statements does not apply new dates.** In **Journals and financial statements**, set **From** to September 1 and **Until** to October 1, then select **Read statements**. The report does not reload. Enter the dates under **Ledger reports** and select **Apply ledger filters** instead.
2. **A bad date range removes the statement date boxes.** Under **Ledger reports**, use October 1 as the start and September 1 as the end. Select **Apply ledger filters**. The statement message says to choose a valid range and retry, but both statement date boxes and **Read statements** are gone. Correct the range under **Ledger reports** and select **Apply ledger filters** again.
3. **The bank match button stays active when there is nothing left to match.** In a branch with one posted expense and one bank line, match the full amount with **Match selected records**. The **Unmatched bank line** list is now empty, but the button remains enabled. Entering another amount and selecting it gives the general finance error. Add a new statement line only if you have a new line to record.
4. **True profit is not the shop’s take-home profit.** Open **Finance** and scroll to **True profit**. The heading says **True profit**, but the note under it says it is not net profit or cash flow. It uses recorded sales, discounts and the cost of the goods sold. Do not use it as the shop’s final profit.
5. **The money form has no way to choose an invoice.** The Finance heading says you can “Post and allocate money.” In **Record money movement**, choose **Supplier payment**. The form lets you type a name and a reference, but it does not let you select an invoice. Ask the owner to record the payment against the invoice if that is what you need.
