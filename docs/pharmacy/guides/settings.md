# Pharmacy settings

## What this screen is for

Open **Settings** in the bar at the top of your pharmacy workspace. It is a menu, not one page. Pick the item that matches what you want to do. The item also called **Settings** opens a separate page for your profile, password, and preferences.

The pictures in this guide show a practice pharmacy.

![The open Settings menu in a practice pharmacy](img/settings-menu.png)

## Who can use it

- Pharmacy staff signed in to their own account can open **Your PIN** to set or change their own PIN.
- The owner or a workspace administrator can change branch assignments and printer settings, and set up counter computers.
- Only the owner can change how cash is counted at closing or turn on the stock hint for other branches.

If a menu item is missing, ask the owner. Do not use someone else's account.

## Five things you can do

### Give a staff member a branch

1. Open **Settings**, then **Branch assignments**.
2. Under **Who works at which branch**, choose the **Branch** and **Member**.
3. Click **Assign**. Check that the person's name is listed next to the right branch.
4. To remove an assignment, find the right person and branch in the list and click **Unassign**.

![Branch assignments with the closing choice and staff list](img/settings-branch-assignments.png)

### Choose how a branch counts cash

1. Finish any open card payments. Close open shifts and drawers. If a counter worked without internet, let it reconnect and finish sending its sales.
2. Open **Settings**, then **Branch assignments**. Find your branch under **How each branch closes**.
3. Pick **Single day** for one count at day close. Pick **Cash shifts** for a count by each cashier before day close.
4. Click **Save choice**. Wait until the page says it was saved for your branch.

### Set the receipt paper and test it

1. Open **Settings**, then **Printer settings**. Choose the **Branch**.
2. Under **Receipt printer and paper**, pick **Thermal receipt printer · 80 mm**, **Thermal receipt printer · 58 mm**, or **Standard printer · A4 sheet**. Match the paper in your printer.
3. Click **Save printer settings** if you changed the paper.
4. Choose a **Test language** and click **Print test page**. In the print window, choose your printer and the matching paper. Check that the text is clear and the ruler line fits on one line.

![The receipt paper field and Print test page button](img/settings-printer-settings.png)

### Set up the computer at your counter

1. On the computer and in the browser you will use at the counter, open **Settings**, then **Counter computers**. Do this before the shift starts.
2. Under **This computer**, choose the **Branch**. Enter a name in **Counter name**, such as Front counter 1.
3. Click **Enrol this computer**. Look for **Enrolled** and check the name and branch.
4. If you need the counter to work without internet, look below for **Prepare this counter for offline**. Enrolling the computer alone is not enough.

![The branch and name fields above Enrol this computer](img/settings-counter-computers.png)

### Set or change your own PIN

1. Open **Settings**, then **Your PIN**.
2. Fill in **Your current password**. Enter 4 to 8 digits in **PIN**, or in **New PIN** if you already have one. Do not pick a pattern, a year, or the end of your phone number.
3. Enter the same digits in **Type the PIN again**.
4. Click **Save PIN** or **Change PIN**. Wait for the message that your PIN is set or changed. Keep it to yourself.

![The Your PIN page with the fields empty](img/settings-your-pin.png)

## What the messages mean

| If you see this                                                                                      | What to do                                                                                                                        |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **Assignment saved.** or **Assignment removed.**                                                     | Check the staff list and branch.                                                                                                  |
| **Saved for** followed by the branch name, or **Saved** by the printer choice                        | The change was saved. Check that you changed the right branch.                                                                    |
| **Unsaved change**                                                                                   | Your paper choice is not saved. Click **Save printer settings** to keep it.                                                       |
| **Print dialog opened.**                                                                             | Check the print window and the paper yourself. The app cannot tell if you printed or cancelled.                                   |
| **Enrolled**                                                                                         | Check the counter name and branch. This does not mean it can take sales without internet.                                         |
| **OFF** under **Offline cash selling**                                                               | Do not try to take a cash sale without internet. A prepared counter can still check prices.                                       |
| **Not set**, **Reset**, or **Locked** on **Your PIN**                                                | Use **Save PIN** if it is not set or was reset. If it is locked after wrong tries, wait or use **Change PIN** with your password. |
| **The two PINs do not match.**                                                                       | Type the same digits in both boxes. If the PIN is too easy to guess, choose a different one.                                      |
| **Your PIN is set.** or **Your PIN is changed.**                                                     | Use that PIN the next time an approval asks for your own PIN.                                                                     |
| **No active pharmacy branch is available.** or **No active pharmacy member is available to assign.** | Ask the owner to check that the branch or staff member is active.                                                                 |
| **This page is not available to you**                                                                | Ask the owner or a workspace administrator to make the change.                                                                    |
| **Page not found**                                                                                   | Use **Settings** in the top bar and choose the item you need.                                                                     |

## What to do when something goes wrong

- If a list does not load, use **Try again** if you see it. Otherwise reload the page. Check whether the change was saved before doing it again.
- If the closing choice will not save because a payment, cash shift, or drawer is still open, finish it at that branch first. Then try **Save choice** again.
- If the print window does not open, allow pop-ups for the workspace and click **Print test page** again. If the line wraps, check the paper size in the app and in the print window.
- If the computer is already set up at another branch or the wrong computer was enrolled, stop and ask the owner to check it before removing anything.
- If you cannot save your PIN, check the message and use your current account password. If you need help, tell the owner what the message says. Do not send your password or PIN.

## What this screen cannot do

These pages do not make sales or take payments. A printer test does not create a sale or a real receipt. **Your PIN** never shows a saved PIN. Assigning someone to a branch does not create a staff account or a branch.

Under **Branch assignments**, the owner can turn on **Show when another branch has an out-of-stock item**. The counter can then show the other branch's name. It does not show quantities or prices, and you cannot take payment for that item at your counter.

## Problems found

### The pharmacy settings address does not open a settings page

1. Sign in to the pharmacy workspace.
2. Enter `/pharmacy/settings` after your workspace address.
3. The page says **Page not found**. No settings form appears at that address.
4. Open **Settings** in the top bar. The pharmacy choices open separate pages. The choice also named **Settings** opens the general settings page instead.

![Page not found inside the pharmacy workspace at the direct settings address](img/settings-not-found.png)
