# Khata staff guide

All names, balances and payments in the pictures are made-up examples.

## What this screen is for

Khata is your shop's record of sales that customers will pay for later. Use it
to see what families owe at one branch, go to the counter to record a payment,
or remind a payer about an overdue amount.

## Who can use it

The shop owner or an administrator the shop has set up can use this screen.
The shop needs the pharmacy counter turned on. Reminders also need the shop's
customer messaging service turned on and set up. If you do not see **Khata**
under **Sell**, ask the owner. Use your own sign-in.

## Five things you can do here

### 1. Choose the branch

1. Open **Sell**, then **Khata**.
2. In **Branch**, choose the shop you want.
3. Click **Show branch**. Check the name next to **Who owes what** before you
   act on a row.

![Khata branch totals and four example accounts with made-up names](img/khata-branch-overview.png)

### 2. Check what a family owes

1. Choose the **Branch** and click **Show branch**. **Total owed** adds up
   the balances still owed. **Accounts owing** counts the accounts that owe
   money. **Overdue accounts** counts those that are past due.
2. Find the family under **Account**. The biggest balances are at the top.
   Check the **Payer** and the last four digits under **Phone** if names are
   alike. The payer is the person responsible for paying.
3. Read **Balance** for what the family still owes and **Limit** for how much
   it can owe. Check **Last payment** and **Status** before you take action.

### 3. Record money already received

1. On the right family's row, click **Collect payment**. Check the branch
   at the counter. For cash, count the opening cash and use **Open drawer**
   first if this counter's drawer is closed.
2. Click **More**, then **Khata payment**. In **Find account**, enter the
   family name or the last four digits of the payer's phone. Click the matching account. The
   counter does not select the family for you.
3. Enter **Amount received (PKR)**. Do not enter more than the family owes.
   Under **Tender**, choose how the payer paid. For anything other than
   **Cash**, first check that the money arrived, then enter the
   **Transfer or wallet reference**.
4. Click **Record payment** once. Wait for the amount received and the payment
   reference to appear. Go back to **Khata** and use **Show branch** to
   check the new balance.

![Khata payment at the counter showing the account search, amount and payment method](img/khata-counter-payment.png)

### 4. Print the payment slip

1. Keep the payment window open after **Record payment**. Check the amount
   received and **Balance still owed** on the slip.
2. Click **Print slip**. Choose your printer in the print window and check
   that the slip comes out.
3. Only click **Another payment** if you have a different payment to record.
   Printing again does not require you to record the payment again.

![Example payment slip with Print slip and Another payment buttons](img/khata-payment-slip.png)

### 5. Remind a payer

1. Use **Show branch** and find the right account. Check that the amount is
   overdue and that the payer has agreed to reminders.
2. Click **Send reminder** on that row. This can send a message right away.
   Only click once.
3. Read the message at the top of **Khata**. A reminder may go by text
   message if WhatsApp cannot reach the payer. If the result is unclear,
   ask the owner to check the message log before trying again.

![Example of a practice reminder that did not send a real message](img/khata-reminder-result.png)

## What the messages mean

| What you see                                                                                                                                              | What to do                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Clear** or **Nothing owed**                                                                                                                             | There is no balance to collect.                                                                                                             |
| **Owing**                                                                                                                                                 | There is money to collect, but the screen is not flagging it as late or over the limit.                                                     |
| **Over limit**                                                                                                                                            | The balance is higher than the limit. Ask the owner before adding any more to the account.                                                  |
| **Overdue since** followed by a date                                                                                                                      | Some money is past due. Check the balance before following up. If the account is also over its limit, the row shows **Overdue since**.      |
| **Not recorded** under **Phone** or **No payment yet**                                                                                                    | There are no phone digits to check or no payment to show, respectively. If you cannot tell two accounts apart, ask the owner before acting. |
| **WhatsApp reminder sent.** or **Reminder sent by SMS because WhatsApp could not reach this payer.**                                                      | No need to send again. SMS means a text message.                                                                                            |
| **WhatsApp reminder prepared in sandbox mode. No message left the pharmacy.** or **SMS reminder prepared in sandbox mode. No message left the pharmacy.** | This was a practice run. The payer got nothing. Ask the owner if you expected a real reminder.                                              |
| **This account was already reminded this week, or the customer already had a reminder today.**                                                            | Do not repeat the reminder.                                                                                                                 |
| **No reminder sent: the account has no overdue balance of at least PKR 100.00.**                                                                          | Check whether the amount is late. Ask the owner to check the branch's smallest amount for reminders and whether it was reminded recently.   |
| **No reminder sent: the payer has not consented to reminders or has no valid number.**                                                                    | Ask the owner to check the number and whether the payer agreed. Do not message without their agreement.                                     |
| **No reminder sent: reminders go out only between 9 am and 10 pm. Try again during those hours.**                                                         | Try between 9 in the morning and 10 at night, by the shop's clock.                                                                          |
| **No reminder sent: neither approved WhatsApp Khata templates nor an SMS sender are configured for this workspace.**                                      | Ask the owner to set up reminders. Nothing was sent.                                                                                        |
| **The reminder could not be confirmed by WhatsApp. Check the message log before trying again.**                                                           | Ask the owner to check the message log first. Do not assume the message failed.                                                             |
| **That Khata account is no longer active on this branch.**                                                                                                | Reload **Khata** and check the branch and account with the owner.                                                                           |
| **Your role or package does not allow that action.** or **You do not have access to Khata (who owes what). To get it, ask the owner.**                    | Ask the owner to check whether you can use this screen or send reminders.                                                                   |
| **The action could not be completed. Nothing was changed; retry.**                                                                                        | Check the branch and row. If you tried to send a reminder, check the message log before you try again.                                      |
| **No active branch**                                                                                                                                      | Ask the owner to open a branch for use.                                                                                                     |
| **No Khata accounts on this branch yet.**                                                                                                                 | Check that you chose the right branch. Ask the owner to help set up a family account if needed.                                             |
| **Showing the first 500 accounts by name. The totals above count every account on this branch.**                                                          | The list shows only the first 500 accounts, but the totals include accounts that are not listed.                                            |

## When something goes wrong

- If you see **Khata unavailable**, click **Reset selection and retry**. Then
  choose your branch again. If it still does not load, tell the owner.
- If **Record payment** is not available, read the note above it. Pick the
  right family, enter a positive amount no higher than the balance, and open
  the cash drawer for cash. For a transfer, the reference must have at least
  four characters.
- If you lose the page or do not see a payment reference, do not take the
  money again. Check the account and ask the owner to check the payment
  before you enter it again.
- If the slip will not print, allow the browser's print window and use
  **Print slip** again. Seeing a print window does not mean paper came out.
- If the balance looks wrong, confirm the branch and payer before you do
  anything. Tell the owner which account, amount and date to check. Do not
  enter a second payment to fix it.

## What this screen cannot do

- It cannot take a new sale, set up a family account, edit a limit or change
  who pays. **Open counter** takes you to the counter. Check the counter's
  branch before you work.
- It cannot move money from a bank or wallet. **Khata payment** records
  money you have already received.
- It does not show each sale and payment or print a full account statement.
  **Print slip** at the counter prints proof of one payment.
- It cannot change reminder settings or show the message log.

## Problems found

**Collect payment does not carry the family to the counter.**

1. In **Khata**, pick a branch with an owing account and click
   **Collect payment** on that family's row.
2. At the counter, click **More**, then **Khata payment**. **Find account**
   is blank and the window says **Choose the khata account.** Find and choose the same
   family by hand before you record anything.

**You can see Send reminder even when the shop cannot send reminders.**

1. As the owner of a shop with the counter turned on but without the customer
   messaging add-on, open **Khata** and choose a branch with an owing account.
2. Click **Send reminder**. The button is there, but the page says
   **Your role or package does not allow that action.** Nothing is sent.

**The reminder messages do not always match the branch's rules.**

1. In a practice shop set up for reminders, set the branch's **Minimum
   balance to remind (Rs)** to PKR 3000 and **Days between reminders** to 3.
   Use **Save reminder schedule**.
2. In **Khata**, click **Send reminder** for an overdue account that owes
   PKR 2425. The message says there is no overdue balance of at least
   PKR 100.00, even though the shop's minimum is PKR 3000. The note under the
   list still says reminders go out at most once a week.
3. Lower the minimum to PKR 100 and try on the same row during sending
   hours, with the payer's agreement on file. The practice reminder is
   prepared. Click **Send reminder** again. The page shows the same
   overdue-balance message instead of saying the reminder was stopped
   because one was already prepared.
