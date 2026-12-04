# Loyalty points

## What this screen is for

Use **Loyalty points** to check a customer's points and see why they changed. You can also set the shop's earning rules, correct points, manage membership, and issue cards.

A customer has one balance across all branches. **Redemption history** shows points spent at the branch you picked.

## Who can use it

The owner or an authorised shop administrator can open this screen if loyalty is included in the shop's package. Open **Sell** and choose **Loyalty points**. If you work at the counter and cannot see it, ask the owner to look up the account or make the change. Use your own sign-in.

## Five things people do here

### 1. Find a customer and check their points

1. In **Customers**, choose the **Branch** whose redemptions you want to check.
2. In **Name, phone or loyalty number**, type the customer's name, the last four digits of their phone number, or the number shown under **Loyalty no.**. The list updates as you type. You can also click **Search**.
3. Check the name and phone ending before clicking the customer's name. Read **Points available**. Scroll down to see when and where points changed, and the receipt number if there is one. Use **Previous** or **Next** if there are more pages.
4. To check points spent at the selected branch, scroll to **Redemption history**. Look for the customer and receipt. **Value** is the amount taken off the bill. **Returned** is how many points went back. Use **Older redemptions** or **Newer redemptions** if shown. **Points liability** higher up shows what unused points could take off bills across the whole shop.
5. If the customer asks to change the language of WhatsApp reminders about what they owe, choose **English** or **Urdu** under **Reminder language** and click **Save reminder language**. This does not send a reminder.

![Customers search showing one fictional customer selected after a search](img/loyalty-customers.png)

### 2. Set how customers earn and spend points

1. In **Earning rate**, read **Current earning rate** if there is one. Under **How points are earned**, pick a listed rate or choose **A percentage of spend I choose** or **Points for every spend step I choose**. For your own rate, fill in **Percentage of spend** or fill in both **Points** and **For every PKR**.
2. Enter the **PKR value of 1 point**. This is how much one point takes off a bill. It changes the value of points customers already have.
3. Fill in **Points expire after (days)** or leave it blank for no expiry. Tick **Khata purchases earn points once the customer pays them off** if you want purchases bought on credit to earn points after full payment.
4. Set **Largest manager adjustment (points)**. This is the total a manager can add or remove for one customer in a day.
5. The form starts with the saved earning rate selected. Click **Save earning rate** when your changes are ready. Check **Current earning rate** and the date above the form. The new earning rate applies from now on. It does not recalculate points already earned.

![Earning rate choices and settings in the sample pharmacy](img/loyalty-earning-rate.png)

### 3. Correct a points balance

1. Find the customer and check their balance. In **Adjust points**, choose **Add points** or **Remove points**.
2. Enter a whole, positive number in **Number of points**, even when removing points. Write why in **Reason**. Include the receipt number if it helps explain the change.
3. If you are the owner, leave **Your manager PIN** or **Your manager authenticator code** blank. The form asks managers for their own credential each time, but ordinary branch manager accounts cannot open this screen. See **Problems found**.
4. Click **Record adjustment** once. Check the new balance and look for **Points adjusted** in the history.

### 4. Pause or restart membership

1. Find the customer. Under **Membership**, check whether they show as **Member** or **Deactivated**.
2. To stop membership at every branch, fill in **Reason for deactivating** and click **Deactivate member**. Check that the status changes to **Deactivated**. The customer keeps their points but cannot earn or spend points. You cannot adjust their points while they are deactivated.
3. To restart membership, make sure the customer has agreed to join again. If their agreement is not on record, record it at the counter first.
4. Fill in **Reason for re-enrolling** and click **Re-enrol member**. Check that **Member** is back.

### 5. Issue, replace or stop a card

1. Find the customer and scroll to **Loyalty card**. For an active member who has agreed to join, click **Issue card** if it says **No card**.
2. Click **Print card** while the square code is still on screen. It only appears when the card is issued or replaced. The cashier can scan it at any branch to link the customer to a bill.
3. If the card is lost and the customer wants a new one, fill in **Reason for replacing or revoking the card**. Click **Replace card** and print the new one. The old card stops working at once. The customer's points stay the same.
4. If the customer does not want another card, fill in the same reason box and click **Revoke without replacing**. Check that the screen says **No card**. This stops the card, not the membership.

![A newly issued sample card with the Print card button and test-only wallet downloads](img/loyalty-card.png)

## What the messages mean

| What you see                                                                                                                                                    | What to do                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Loyalty access required**                                                                                                                                     | Ask the owner to check your sign-in and whether the shop's package includes loyalty.                                                                                                                                                                           |
| **Ledger unavailable**                                                                                                                                          | Click **Reset selection and retry**. Pick the branch and customer again. Tell the owner if it still will not open.                                                                                                                                             |
| **No active branch**                                                                                                                                            | Ask the owner to activate a branch.                                                                                                                                                                                                                            |
| **Points are not being earned**                                                                                                                                 | Ask the owner to set an earning rate. Existing points are still available to spend.                                                                                                                                                                            |
| **Loyalty settings saved as a new version**                                                                                                                     | Check the current rate and date above the form.                                                                                                                                                                                                                |
| **The rate was not saved**                                                                                                                                      | Check the rate, point value and expiry. Use a point value of PKR 0.01 to 1,000. Use 1 to 3,650 whole days for expiry or leave it blank. The rate must be above zero and cannot give back more than the amount spent. Use a whole number for the manager limit. |
| **No matching customers** or **Showing the first 50 matches**                                                                                                   | Try a more exact name, phone ending or loyalty number. If the customer has not been linked, ask at the counter. Get their agreement first.                                                                                                                     |
| **No points entries for this customer yet** or **No points have been redeemed**                                                                                 | No changes for that customer or no points spent at that branch are listed yet. Check the customer or branch if you expected an entry.                                                                                                                          |
| **This view has reached its 10,000-page limit**                                                                                                                 | Older entries still exist but this screen cannot show them. Ask the owner for help.                                                                                                                                                                            |
| **Branch balances merged**                                                                                                                                      | Old branch balances were combined. Nothing was added or removed by the move.                                                                                                                                                                                   |
| **Adjustment recorded. New balance:** or **This adjustment was already recorded**                                                                               | Check the balance and history. Do not enter the same change again.                                                                                                                                                                                             |
| **Enter a whole number of points above 0** or a message asking for a reason                                                                                     | Enter a whole number above zero and give a reason at least three characters long.                                                                                                                                                                              |
| **A removal cannot take the balance below zero**                                                                                                                | Check the available points. Remove no more than the customer can spend.                                                                                                                                                                                        |
| **Adjustment not recorded. Enter your manager PIN** or **Adjustment not recorded. Enter your manager authenticator code**, or a message about the manager limit | Managers must use their own four- to eight-digit PIN or current six-digit authenticator code, depending on the shop's approval setting. Ask the owner to handle a change over the limit. Do not split it into smaller changes.                                 |
| **Points cannot be adjusted while the member is deactivated**                                                                                                   | Do not make the correction until the member has rejoined.                                                                                                                                                                                                      |
| A message saying the customer **has not given loyalty consent**                                                                                                 | Check that the customer is an active member and that their agreement is on record. **Member** alone does not show that they agreed. Record genuine agreement at the counter if it is missing.                                                                  |
| **This adjustment was already recorded with different details**                                                                                                 | Check the history before making another change. Ask the owner if the history does not match the receipt.                                                                                                                                                       |
| **Card issued**, **New card issued**, or **Card revoked**                                                                                                       | Print a new card while the code is shown. After replacement or revocation, do not use the old card.                                                                                                                                                            |
| **This customer has no working card** or **The card was changed at the same time**                                                                              | Reload and check the card status before trying again. If asked for a card reason, give 3 to 200 characters.                                                                                                                                                    |
| **Allow pop-ups for this site, then print again**                                                                                                               | Allow new windows for the shop's site and click **Print card** again without leaving the page.                                                                                                                                                                 |
| **Test only** or **This browser cannot save the test pass**                                                                                                     | These downloads are for tests. Do not give them to customers. Use **Print card** for a working card.                                                                                                                                                           |

## What to do when something goes wrong

1. If a save stalls or the screen says to try again, wait for **Saving…** to clear. Then check the balance, history, membership or card status before you repeat the step.
2. If a customer or branch is no longer available, go back to **Customers** and select it again. If it still does not appear, ask the owner.
3. If the numbers look wrong, check the branch, customer, receipt and any points returned. Tell the owner what you expected and the exact message you saw. Do not make a second correction to cover an unexplained difference.
4. If you closed the page before printing a new card, do not look for its old code. Use **Replace card** with a reason to make a new one.

## What this screen cannot do

- It cannot spend points, finish a sale or refund a bill. Use **Open counter** for checkout work.
- It cannot show clinical records, add a new customer, or record their agreement to join. Link the customer and record agreement at the counter.
- It cannot send a WhatsApp reminder. It only saves the language choice.
- It cannot give customers a working Apple Wallet or Google Wallet pass. The two download buttons are for tests only.
- It cannot change prepaid balances here. **Manage prepaid tiers** and **Prepaid balance and ledger** open a separate screen.

## Problems found

### Branch managers are told they can make changes, but cannot open the screen

1. As the owner, select a customer. Read the manager instructions under **Adjust points**. After deactivation, **Membership** also says branch managers can re-enrol a member.
2. Sign in as a branch manager who is not a shop administrator. Open the **Loyalty points** address.
3. The page shows **Loyalty access required** instead of the forms. Ask the owner to make the change.

### A deactivated member is still offered a card

1. As the owner, find a member who has agreed to join and has no card. Fill in **Reason for deactivating** and click **Deactivate member**.
2. **Issue card** is still shown. Click it. The message says the customer has not given loyalty consent, even though they had agreed before. No card is issued.
3. Check **Membership** first. Do not issue a card unless the member has rejoined and their agreement is on record.
