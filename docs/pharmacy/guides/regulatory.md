# Branch regulatory profile

## What this screen is for

Use this page to check what is on file for a shop branch. It keeps the branch's address, licence, pharmacist details, tax details, and how long records are kept. A new version starts on the date you choose. Older versions stay in the list.

## Who can use it

The shop owner or a workspace administrator can open the page and make changes. If you cannot see **Regulatory profile** in **Settings**, ask the owner to check the record with you.

## Five things you can do here

### 1. Check a branch and its past records

1. Open **Settings**, then choose **Regulatory profile**.
2. Under **Branch**, use **Which branch is this profile for?** to choose the shop by name and city. Check that it is the right shop before you enter anything.
3. Read the status above the branch details. When a version is **In force**, the page shows its start date and when the licence and pharmacist's registration end.
4. Scroll to **Effective-dated versions**. Read the **From** and **To** dates to see when each version applies. There is no button to open or change a row.

![Branch picker and a warning that the example branch has no profile in force](img/regulatory-overview.png)

![A future version marked Scheduled in the branch's version list](img/regulatory-history.png)

### 2. Correct a branch's province

1. Choose the branch in **Which branch is this profile for?**
2. In **Province this branch operates in**, choose the province where the shop really is.
3. Select **Save province**. Look for the message saying the branch now operates in that province.
4. If the old profile was in force, record a new version for the right province. The old version stays in the list, but the shop cannot dispense on it after the province changes.

### 3. Save a licence or renew the branch's details

1. Choose the branch. Go to **Record the first version** or **Record the next version**. Under **Effective from**, enter the date the new details should begin. It must be later than the latest start date already on file.
2. Check **Province**, **Premises address**, and **Premises city**. The address and city must match the branch's saved details. Fill in **Medicine storage at these premises**. The phone number is optional.
3. Under **Licence**, choose **Licence category** and enter the number and dates as printed. Under **Licence evidence**, select **Choose File** and pick a PDF or a clear photo of the licence. Wait for **Licence evidence attached.** Tick only the boxes under **Permitted schedules** that match what the branch can hold.
4. Under **Qualified person**, enter the pharmacist's **Registration number**, **Registered from**, and **Registered to**. In **Coverage roster**, type where the branch keeps the roster.
5. Under **Tax and retention**, choose **Fiscal status** and enter the number of years for each of the three kinds of records. **NTN** and **STRN** can be left blank. Ask the owner for any details you do not know.
6. Select **Save this version**. Look for **Version [number] saved.** Then check the row in **Effective-dated versions**. Saving does not always make the version **In force**.

### 4. Record the hours the pharmacist covers the branch

1. Choose the branch. Scroll to **Pharmacist coverage hours**.
2. Select **Add window**. Check which days are already ticked. Leave only the days that have the same hours.
3. Enter the start and end in **From (HH:MM)** and **Until (HH:MM, 24:00 for midnight)**. Use the shop time shown in this section. For a shift that runs past midnight, end the first window at **24:00** and start a second one at **00:00** on the following day.
4. Use **Add window** for other hours. To take out a row, select its **Remove window 1**, **Remove window 2**, or other matching button.
5. Select **Save coverage hours**. Check for **Coverage hours saved.** If you removed every row and saved, look for **Coverage hours cleared.**

![A saved Monday time slot in Pharmacist coverage hours](img/regulatory-coverage.png)

### 5. Take or review the shop's tax self-check

1. Find **FBR: am I Tier-1?** below the version list. This check is for the whole workspace. Select **Take the self-check**. If the check is still up to date, select **Review the self-check** instead.
2. Choose **Yes**, **No**, or **Not sure**. Leave an amount blank if you do not know it. Do not guess.
3. Select **Check and save**. Read the result under **Your latest answer**.
4. Check the date for answering again. Ask the owner or tax adviser if the result is unclear or the shop's details change.

![The tax self-check result says to ask a tax adviser when the answers are unsure](img/regulatory-self-check.png)

## What the messages mean

| What you see                                                                                                                   | What to do                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **In force**                                                                                                                   | The version applies now. Check its dates before using it to answer a question about the branch.                                                                                                                |
| **No profile** or **No versions yet**                                                                                          | Check the list. If it is empty, ask the owner to record the first version. If a row says **Scheduled**, a future version is on file but none has started yet. Do not dispense if there is no version in force. |
| **Not in force**                                                                                                               | The saved version does not allow the branch to dispense or finish setup. Read the reason. If the licence or pharmacist's registration expired, tell the owner and use current documents for the new version.   |
| **Scheduled** or **Superseded**                                                                                                | A scheduled version starts later. A superseded version has ended. **Open-ended** means the version has no set end date. It does not mean the licence never expires.                                            |
| **Pending legal review**, **Provisional — awaiting DevFathom rule review**, or nothing to choose under **Permitted schedules** | The branch's rules still need review. You may be able to save a record, but that does not clear the block. Tell the owner and ask DevFathom support.                                                           |
| **[Province] rules are not published yet**                                                                                     | Check the branch's province and the start date. If both are right, ask your DevFathom account manager. Do not choose a different province to get past the message.                                             |
| **A newer confirmed rule set is available**                                                                                    | Have the owner record a new version for the newer rules. The older record does not update by itself.                                                                                                           |
| **Finish this profile**                                                                                                        | The record is missing the shop's real address and city. Have the owner record a new version using the shop's licence and address.                                                                              |
| **Premises and licences is now marked done** or **Premises and licences is still outstanding**                                 | The save went through either way. If the step is still open, select **Back to your setup steps** to look up the reason.                                                                                        |
| **Hours check off** or **Hours check on**                                                                                      | Your saved hours are for your records. If the check is on, it uses the branch's published rules, not the hours you enter here. The usual pharmacist check at the counter still applies.                        |
| **Not answered** or **Twelve months have passed**                                                                              | Select **Take the self-check** and answer it.                                                                                                                                                                  |
| **Tier-1: FBR integration required**, **Not Tier-1**, or **Unsure: ask your tax adviser**                                      | These are results based on the answers. Share a Tier-1 or unsure result with the owner and tax adviser. A Not Tier-1 result is not an official decision.                                                       |

## What to do when something goes wrong

- If the page is not available to you, ask your workspace administrator. If the page says **No pharmacy branch yet**, ask your DevFathom account manager to add the first branch.
- If a message appears by a field, fix that field and choose **Save this version** again. Check that each end date comes after its start date. Use whole numbers from 1 to 30 for the years. If the start date is too early, check the latest **From** date in the list.
- If a licence file fails to upload, check your connection and try a PDF or a clear photo. If the message says the file is too large, use a smaller copy. Wait for **Licence evidence attached.** before you save.
- If the branch does not load, try again before entering anything. If you are not sure a save went through, check **Effective-dated versions** before trying another save.
- If a coverage window is rejected, tick at least one day. Check that the end time is later than the start time. If coverage hours are unavailable, select **Retry**. If a save asks you to reload, note your changes before selecting **Reload coverage hours**. A successful reload replaces your unsaved changes.
- If you still cannot save, tell the owner which branch you chose, what you clicked, and the exact message. Do not send licence files or customer details in a support message.

## What this screen cannot do

- It cannot change or remove an old profile version or change the branch's saved street address or city.
- It cannot issue a licence, confirm provincial rules, or let the shop dispense when it has no valid profile.
- It cannot prove a pharmacist was at the shop or replace the pharmacist's check at the counter.
- It cannot register the shop with the tax office or give tax advice.

## Problems found

1. **A saved version can still look like no profile has been recorded.** On a branch with no versions, enter a future **Effective from** date, fill in the form, and select **Save this version**. The list shows **Scheduled**, but the top still says **No profile** and the form still says **Record the first version**. Check the list before trying to save it again.
2. **The address field looks like a place to change the branch address.** On a branch with published rules, fill in the form and attach the licence. Change the filled-in **Premises address** and select **Save this version**. The screen rejects it with **The premises address must match the selected branch address.** Ask the owner to correct the saved branch address first.
