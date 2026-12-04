# Medicines

## What this screen is for

Use this screen to set up and check the shop's medicine list. You can bring in a list from a file, check what the file said, add a draft for one medicine, or ask to correct a medicine name.

Open **Stock**, then **Medicine catalog**. The page is headed **Medicine catalogue**. If **Medicine catalog** is already on the top bar, click it there. The review screen for pharmacists is headed **Catalogue review**.

![The Medicine catalogue screen in a sample pharmacy](img/medicines-overview.png)

## Who can use it

- The owner or someone who runs the shop's workspace can open the full page. Ask the owner if you can see the page but cannot add or change anything.
- A pharmacist the shop has set up to review medicine changes can use **Catalogue review** to check and decide requests. Their screen does not show the upload or add-medicine forms.
- If you work only at the counter, ask the owner or reviewing pharmacist to handle a change. Use your own sign-in.

## Five things you can do here

### 1. Bring in a medicine list

1. Under **Medicine import template**, click **Download Excel template** or **Download CSV template**. Open **What each column means** if you need help filling it in. Put one medicine on each row.
2. Under **Source and branch**, choose your **Branch** and click **Show batches**.
3. Under **Stage a source file**, click **Choose File** under **Source file** and pick your file. When **Column mapping** appears, check that each heading on the screen points to the right column in your file.
4. If you supplied a quantity column, choose **Packs** or **Units** in **Quantity column counts**. A pack can contain several units. Check how the old shop list counted them. If your file lists medicines only, leave the quantity column out.
5. Click **Stage for review**. This keeps a copy for checking. It does not add stock.

![Checking the columns of a sample medicine file before sending it for review](img/medicines-file-setup.png)

### 2. Check what a file contains

1. Choose the **Branch** and click **Show batches**. Click the file name in the list that appears.
2. Under **Candidates and source quantities**, type a name or old code in **Name, legacy code or source key**. To narrow the list further, choose an option in **Review filter**, then click **Search**.
3. Click a medicine name. Read the details below the list. Check the amounts against the original file. Click **Close detail** when you are done.
4. To take a copy of the rows on that page, click **Export this page’s references**. Use **Previous** or **Next** when shown to see other pages.

![Details for a sample row after its medicine was created](img/medicines-file-row.png)

### 3. Get a file approved and create the medicines

1. Open the file and check its rows. Under **Create catalogue medicines from this file**, click **Ask to create 2 medicines**. The number on your button will match your file.
2. Ask the reviewing pharmacist to open **Catalogue edits awaiting approval**. On the review screen, they click **Review proposed medicines**, then **Medicine details** on the rows they need to check.
3. The reviewer clicks **Approve edit** if the file is right or **Reject edit** if it is not. If nobody else can review, the owner follows the approval prompt shown on the page. Use only your own code or PIN.
4. After approval, go back to the file and reload the page. Click **Create medicines**. Wait for the result. Approval by itself does not create the medicines. Creation does not put stock on the shelf.

![A pharmacist checking the rows of a sample file before approving it](img/medicines-review.png)

### 4. Add one medicine as a draft

1. Go to **Add medicine**. If **Search DRAP reference by name or registration number** is shown, enter the name or number and click **Search**. Click **Use this row** only if it is the right medicine. If there is no right match, enter the details yourself.
2. Fill in **New medicine name**, **Strength**, **Dosage form**, **Pack** and **DRAP registration number**. Enter the number of items in the pack, not the number of packs on the shelf.
3. Check **Prescription only** and **Controlled drug**. Pick **Yes** or **No** for each answer that was not filled in. Ask the pharmacist if you are unsure. If you picked the wrong row, click **Clear auto-fill** and start again.
4. Click **Confirm and save draft**. The draft has no price and cannot be sold. It appears in **Reference review workbench** under **Medicine reference connectors**. If the person who reviews your requests cannot see the draft there, tell the owner. See **Problems found** below.

![The Add medicine form filled in with a sample medicine](img/medicines-add-draft.png)

### 5. Ask to correct a medicine name

1. Go to **Catalogue edits awaiting approval**. Type at least two letters in **Find catalogue item to edit**.
2. Choose the right **Catalogue item**. Type the corrected name in **Proposed product name**.
3. Click **Submit edit for review**. The old name stays in use until a reviewer approves the change.
4. The reviewer checks the old and new names in the request, then clicks **Approve edit** or **Reject edit**.

## What the messages mean

| If you see                                                                                                                  | What to do                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **No active branches**                                                                                                      | Ask the owner to check the shop's branch setup.                                                                                                   |
| **No batches on this page**                                                                                                 | Check your branch and file. If no file has been sent for review yet, use **Stage a source file**.                                                 |
| **Rows ready for column mapping**                                                                                           | Check where the headings point. If you supplied a quantity, tell the screen whether it counts packs or units.                                     |
| **Rows staged for review** or **This file was already staged**                                                              | Open the saved file and check the rows. You do not need to send the same file again.                                                              |
| **No candidates match** or **No matching catalogue items**                                                                  | Check the spelling and try a shorter name. When checking a file, clear the search, choose **All candidates** or open a different file.            |
| **Not supplied**, **Not recorded**, or a missing batch, expiry date or price                                                | The old file did not give the screen a usable value. Check the pack or the original paperwork. Do not guess.                                      |
| **Not reviewed yet** on a file row                                                                                          | Check **Catalogue medicine** in the row details to see if it was created. The old file row keeps this label even after approval and creation.     |
| **Name collision — keep separate**                                                                                          | Two items look alike in the file. Check both packs before asking anyone to change the names.                                                      |
| **Waiting for approval** or **Pending review**                                                                              | Ask the reviewer to check the request. Do not send a second copy.                                                                                 |
| **No catalogue edits are awaiting review**                                                                                  | There is nothing waiting in this list. If you expected a request, check that it was sent and reopen the page.                                     |
| **You submitted this edit, so another reviewer must approve it**                                                            | Ask the person named on the screen. Do not use someone else's sign-in, PIN or code.                                                               |
| **Approved — ready to create**                                                                                              | Click **Create medicines** when ready.                                                                                                            |
| **Request rejected** or **Edit rejected.**                                                                                  | Ask the reviewer what needs fixing. Check the file or name before making another request.                                                         |
| **Edit approved.**                                                                                                          | A name change is approved. For a file, you still need **Create medicines**.                                                                       |
| **Out of date**                                                                                                             | The medicine changed while the request was waiting. Reject the old request and send a fresh one after checking the current details.               |
| **All medicines created**                                                                                                   | The medicine entries were made or matched. Check any notes about earlier matches, missing barcodes or other details left out. No stock was added. |
| **Finished: … rows not created**                                                                                            | Open the row links or use **Could not be created**. Correct those rows in the file and send it again. Matches already made are not added twice.   |
| **No DRAP reference data has been uploaded**, **DRAP reference search is unavailable** or **No DRAP reference row matches** | Check the spelling. You can fill the draft by hand if you have the correct facts. Ask the pharmacist if you are not sure.                         |
| **Already in catalogue**                                                                                                    | Do not add another copy. Check the existing entry.                                                                                                |
| **Unsaved draft**                                                                                                           | Check the filled details and use **Confirm and save draft**. If the row was wrong, use **Clear auto-fill**.                                       |
| **… is required.** or **Choose yes or no.**                                                                                 | Fill the marked field or choose an answer. Do not guess at the prescription or controlled drug answers.                                           |
| **… was saved as a draft**                                                                                                  | Nothing is ready to sell. Ask for the draft to be checked and published.                                                                          |
| **In review**, **Reviewed**, or **Saleable** in the reference list                                                          | The draft is waiting to be checked, waiting to be published, or marked ready for sale. The label does not mean the shop has stock.                |

## What to do when something goes wrong

- If a file will not open, try the downloaded template. Use a CSV or Excel file with no more than 20,000 rows. The screen shows the file size limit next to **Stage a source file**. If it is too big to send, split it into smaller files.
- If a button is grey, check whether you picked a branch or medicine, filled the required fields, or still need approval.
- If a send or save fails, write down the message and the file or medicine name. Reopen the page and look for the result before you try again. Do not send patient details when asking for help.
- If the screen says you cannot do the step, or the approval code or PIN is refused, stop and ask the owner or reviewer. If **Reset selection** is shown, click it and pick the branch and file again. That does not change any medicines.

## What this screen cannot do

- It does not receive stock, count what is on the shelf, dispense prescriptions or ring up sales.
- The amounts in an uploaded file are not proof of stock, a batch number or an expiry date. A file is not a stock count.
- It does not fill prices into a draft for one medicine. Saving that draft does not make it ready to sell.
- The quick edit on this page proposes a name change. It is not a form for changing every field on an existing medicine.

## Problems found

1. The template mentions opening stock, but this page does not add it. Open **Medicine catalog** and read the text under **Medicine import template**. Then read the line under **Medicine catalogue** at the top. You can bring in the old counts for reference, but enter and check actual stock separately.
2. A row can still say **Not reviewed yet** after its medicine is created. Stage a file, get it approved and click **Create medicines**. Open one of its medicine names. The top of the detail says **Not reviewed yet**, even though **Catalogue medicine** says **Created**. Use the latter to check what was created.
3. The pharmacist's review screen can miss drafts added by hand. In a shop where the owner adds medicines and a separate pharmacist reviews changes, save a draft with **Confirm and save draft**. As the owner, open **Medicine reference connectors** and find the draft under **Reference review workbench**. **accept** is refused, and **Publish assertions** stays grey. Open **Medicine catalog** as the reviewing pharmacist. The draft and the workbench are missing. The file approval steps still work, but this draft cannot be published by those two people from this screen.
4. For a file with one medicine, the request button reads **Ask to create 1 medicines**. Pick a file with one named row and click **Stage for review** to see it. The count is one.
