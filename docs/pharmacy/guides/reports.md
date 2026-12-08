# Pharmacy reports

## What this screen is for

In the **Reports** menu, choose **Reports & Insights** to see sales, cash, refunds, and stock at a glance. Use it to decide what to check next. Sales and cash use the dates you pick. Most stock figures show what is on hand now, not what was on hand on those dates.

The pictures in this guide show a practice shop with made-up records.

## Who can use it

Use your own shop sign-in. Ask your shop owner or administrator to set up your access to **Reports** and tell you which branches you can see. Some staff can see stock reports but not money figures. **All available** means the branches you can see, not necessarily every branch in the shop.

**Compare branches** and **Daily owner digest** are for owners or shop administrators. Branch comparison also needs access to money figures. A cashier who only works at the till may not be able to open **Reports** at all.

## Five things people do here

### 1. Check sales and stock for a branch

1. Open the **Reports** menu and choose **Reports & Insights**. Under **Report filters**, choose a **Branch** or choose **All available**.
2. Set **From** and **To**. Both dates count. If you need to narrow the report, pick a **Supplier**. Leave **Ingredient ID** and **Batch ID** blank unless you have the exact codes.
3. Select **Apply filters**. In **Selected period at a glance**, check the branch and dates before reading the figures.
4. Open **How is this calculated?** if a number looks off. The **Organization-wide safety queue** always shows the latest records across the whole shop. Your filters do not change it.

![Report filters and the sales, cash, and stock summary for a practice branch](img/reports-overview.png)

### 2. Find today's checks

1. Pick a **Branch** and dates in **Report filters**, then select **Apply filters**.
2. Scroll to **Daily work pack**. Select **Refresh daily work pack** to get a fresh list.
3. If a task appears, open **Details** on that task. Use the link shown with it, such as **Review stock**, **Review money checks**, or **Review supplier returns**.
4. Read **What was checked** before calling the list clear. Open **How this list was prepared** to see the branch and dates. The work pack does not use the supplier, ingredient, or batch filters. Some checks use today's records even when you pick past dates.

![Daily work pack showing how the list was prepared and which checks ran](img/reports-daily-work-pack.png)

### 3. Save or print the report

1. Set your filters and select **Apply filters**. Check the branch and dates in **Selected period at a glance**.
2. Select **Export CSV** for a small file you can open in a spreadsheet. It has the chosen filters and the main summary figures. It does not contain the work pack or a list of individual sales.
3. For a printed copy or a PDF, wait for **Preparing report for print…** to change to **Print / Save as PDF**. Select **Print / Save as PDF**. Choose your printer or **Save as PDF** in the print window. Check the preview before you finish.

### 4. Compare branches

1. Set **From** and **To** in **Report filters**. Select **Apply filters**.
2. Select **Compare branches**. Check the dates under **Comparison dates**. Change them there if needed, then select **Apply dates**.
3. Read the rows under **Branch performance**. The table puts the branches side by side. It shows sales, margin, an estimate of missed sales, stock at risk of expiry, and **Khata overdue** (overdue shop credit). To return to the main screen, open **Reports** and choose **Reports & Insights**. Check the filters again.

For other questions, **Replenishment** opens the stock planning report. **Repeat purchasing** opens the repeat buying report. **Supplier-credit follow-up**, when shown, opens the report for supplier claims and credits.

![Branch performance table for the two branches of the practice shop](img/reports-branch-comparison.png)

### 5. Turn the daily owner summary on or off

1. Scroll to **Daily owner digest** and find the branch you want.
2. Set **Digest time** in your shop's time zone. Select **Turn on digest**. Look for **Digest settings saved.** and **Active**.
3. Check **Digest history** after the scheduled time. **Captured** means the summary was saved here. It does not mean a message was sent.
4. To stop future summaries for that branch, select **Turn off digest**. Check that the branch says **Disabled**. The **WhatsApp** line stays **Disabled** even when the branch summary is on.

![Daily owner digest with a practice branch turned on and WhatsApp disabled](img/reports-owner-digest.png)

## What the messages mean

| What you see                                                                                                               | What to do                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Reports unavailable**                                                                                                    | Read the line below it. If asked, sign in again. If you still cannot open reports, ask your administrator to check your access and whether Reports is turned on for your shop.                                    |
| **No reportable branches**                                                                                                 | Ask your administrator to check that the shop has an active branch you can see.                                                                                                                                   |
| **Enter valid dates with From on or before To. No report was loaded.**                                                     | Put the earlier date in **From** and the later date in **To**. Select **Apply filters** again.                                                                                                                    |
| **Selected supplier unavailable** or **Supplier names could not load**                                                     | Select **Apply filters** again. If the supplier is still missing, choose **All suppliers** or ask your manager before using the figures.                                                                          |
| **Report could not load** or **Reports could not load**                                                                    | Check the branch, dates, and your connection. Use **Apply filters** or **Try again**, whichever is shown.                                                                                                         |
| **—** or **Not calculated yet**                                                                                            | Do not read this as zero. A dash means the figure is missing or does not apply. Stock alerts and recommended orders may not have been checked yet.                                                                |
| **Not computed · no final day close in period**                                                                            | No final cash count is recorded for those dates. Check the day close with the person who closed the till.                                                                                                         |
| **Review** next to cash variance or refunds                                                                                | Check the till or refund records with your manager. It is a prompt to look, not proof anyone did something wrong.                                                                                                 |
| **Checking your records. Other reports are still available.** or **Preparing report for print…**                           | Wait for the work pack to finish. You can still read the rest of the report.                                                                                                                                      |
| **Daily work pack unavailable** or **Daily work pack could not load**                                                      | Pick an available branch and valid dates. Select **Apply filters**. If shown, select **Retry daily work pack**.                                                                                                   |
| **Nothing to act on from these checks** or **Nothing to do from the checks that loaded**                                   | There are no tasks from those checks. Read **What was checked**. An empty list does not mean everything was checked.                                                                                              |
| **Checked**, **Items to review**, or **Advice ready** under **What was checked**                                           | **Checked** means that check ran. Open **Details** for **Items to review**. **Advice ready** means expiry notes are available, but the notes may say there is too little history to make a recommendation.        |
| **Could not load**, **Unavailable**, or **No eligible stock** under **What was checked**                                   | For a failed check, select **Refresh daily work pack**. **No eligible stock** means the expiry check found no available, unexpired stock to assess.                                                               |
| **No recorded demand**, **No completed receipts**, or a request to choose one branch                                       | Pick one **Branch** for demand or staffing and check the dates. If there are still no records, do not treat this as proof that no customers came in or asked for an item.                                         |
| **Insufficient history** in the expiry advice                                                                              | The shop has too little recent sales or dispensing history for the advice. Check the stock and supplier's terms yourself. If there is no **Create draft proposal** button, you cannot make a draft from that row. |
| **No anomaly signals match these filters** or **No pack authentication flags match these branches**                        | Nothing was flagged for that view. Check the dates and branch. An owner can select **Refresh signals** to check for unusual activity again. No flags does not guarantee there are no problems.                    |
| **Expiry advice could not load** or **The draft could not be created**                                                     | For missing advice, select **Apply filters** again. For a failed draft, ask your manager to check whether the stock still qualifies. Do not assume a return was started.                                          |
| **The anomaly action could not be completed** or **The flag could not be acknowledged**                                    | Check that you entered a reason. If you used **Snooze with reason**, also check **Snooze until**. Ask your manager if the action still fails.                                                                     |
| **Draft expiry claim created for human review**, **Anomaly signal state updated**, or **Authentication flag acknowledged** | The note, check, or draft was saved. No stock was moved and nothing was sent to a supplier.                                                                                                                       |
| **Comparison unavailable**                                                                                                 | Check **From** and **To**, then select **Apply dates** again. If the message says you cannot use it, ask the shop owner.                                                                                          |
| **Digest settings could not be saved** or **No digests captured yet**                                                      | If saving failed, check **Digest time** and retry. If history is empty, check that the branch is **Active** and that its scheduled time has passed.                                                               |
| **No messages are sent.**                                                                                                  | Check **Digest history** in Reports. Do not wait for a WhatsApp message.                                                                                                                                          |

## What to do when something goes wrong

1. Check that you are in the right shop. Check **Branch**, **From**, **To**, and any other filters. Select **Apply filters** again.
2. If a number looks wrong, check its label and the **Updated** time. Stock figures, money figures, and the safety queue do not all cover the same time or branches. If you still cannot explain the difference, ask your manager to check the original records before you act.
3. If the page keeps failing, note the branch, dates, what you clicked, and the message shown. Give that to your manager or administrator. Leave out customer details. Do not report missing figures as zero.

## What this screen cannot do

- It cannot ring up a sale, issue a refund, close the till, change stock, or send an order. Some links open other screens where staff can follow up.
- Expiry advice does not return stock to a supplier. **Create draft proposal**, when shown, only makes a draft for someone to review and submit.
- Staffing suggestions do not change anyone's shifts. Missed sales and expiry risk are estimates, not money already lost. An unusual activity flag is not proof of a mistake.
- A supplier, ingredient, or batch filter cannot give you matching cash, cash variance, or refund figures. Those figures show a dash with any of those filters on.
- This screen does not send WhatsApp messages. Turning on the daily owner summary only sets up a summary in **Digest history**.

## Problems found

### Sales details use different dates

1. In **Report filters**, pick a branch and dates other than the dates shown when the screen first opens. Select **Apply filters**.
2. Go to **Available reports**. Under **Sales and margin**, select **Drill through** beneath **Selected-period sales**.
3. The branch stays selected, but the dates reset. For the dates you wanted, reapply the filters and read the figures in **Selected period at a glance** instead.

### Saving the digest clears report filters

1. Pick a branch and dates in **Report filters**, then select **Apply filters**.
2. Under **Daily owner digest**, select **Turn on digest** or **Turn off digest** for a branch.
3. After **Digest settings saved.**, the report is back on its starting filters. Pick your branch and dates again before reading the report.

### There is no way to save a new time while leaving the digest on

1. Turn on a branch digest. Wait for it to show **Active**.
2. Change **Digest time**. The only button for that branch is **Turn off digest**.
3. To change the time, turn the digest off, then set the new time and select **Turn on digest** again. Check that the branch says **Active** at the new time.

### The digest text mentions WhatsApp, but it cannot send messages

1. Find **Daily owner digest**. The note mentions an owner WhatsApp version.
2. Turn on a branch digest. The **WhatsApp** line still says **Disabled**. Look in **Digest history** instead.
