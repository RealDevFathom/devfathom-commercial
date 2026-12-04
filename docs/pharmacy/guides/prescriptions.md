# Prescriptions

## What this screen is for

Open **Dispense** → **Prescriptions**. Use this screen to save a picture of a prescription and enter the medicines before handing them out. The **Prescription register** shows how much remains on each line. **Refill support** makes a medication card from what was actually handed out.

The screenshots below use practice records.

## Who can use it

This screen is for pharmacists and pharmacy administrators who have been given access. A cashier account on its own cannot open the records. To save a refill reminder, you also need to be allowed to dispense. If you are working as a pharmacist, use the branch that handed out the medicine. Ask the owner if your branch is missing.

## Five things you can do here

### 1. Add a patient

1. Check the **Patient** list under **Capture prescription** first. If the person is not listed, go to **Patients and prescribers**.
2. Under **New patient**, enter **Patient name**. **Phone (optional)** and **CNIC (optional)** can be left blank.
3. Click **Add patient**. The new patient is selected in **Capture prescription**. Check the name before you continue.

### 2. Add a prescriber

1. Check the **Prescriber** list first. If the doctor is not listed, go to **New prescriber** under **Patients and prescribers**.
2. Enter **Doctor name** and **Registration number** as printed on the prescription. The phone and clinic or hospital are optional.
3. Click **Add prescriber**. The new doctor is selected in **Capture prescription**. If the registration number is already listed, select the existing entry instead.

![The patient and prescriber forms, with confirmation that both practice records were added and selected](img/prescriptions-directory.png)

### 3. Save a prescription

1. Under **Capture prescription**, select the **Patient** and **Prescriber**. Check who the screen says you are capturing for.
2. Under **Prescription source**, choose **Paper prescription** or **Photo received digitally**. Under **Prescription image**, click **Choose File** and select a clear picture. Use one JPEG, PNG, or WebP image. It can be up to 5 MiB and 25 megapixels. A PDF or an animated picture will not work.
3. Fill in **Valid from**, **Valid until**, and **Repeats**. Leave **Repeats** at zero if the prescription allows no repeats. Under **Where is the original prescription?**, choose **Returned / not held** or **Held at pharmacy**.
4. Type part of the name in **Search medicine names**, then choose the item from **Medicine**. Choose the **Medicine form**. Enter the **Prescribed quantity (units)** and copy the **Directions** from the prescription.
5. Click **Add line** for each additional medicine. Use **Remove line** on any line you added by mistake. The form takes up to 30 lines.
6. Click **Capture prescription**. Wait for the saved message and check the **Prescription register**. Saving does not mean the pharmacist has approved dispensing.

### 4. Check a prescription and open its image

1. Find the patient in the **Prescription register**. Check the prescriber, dates, medicine, and form. Each medicine has its own row. Scroll the table sideways if you cannot see every column.
2. Check **Remaining** for the total still allowed on that line, including any repeats. It is not a stock count. Check **Original prescription** to see whether the shop kept the original.
3. Click **View attachment** under **Image** to open the saved picture in a new tab. Close the tab when done. If the row says **Reference only · no uploaded attachment**, there is no picture to open from that row.

![The register showing a saved image, remaining quantities, and a practice record with no image](img/prescriptions-register.png)

### 5. Save a refill reminder and get the medication card

1. Go to **Refill support**. Choose the branch that handed out the medicine under **Dispensing branch**.
2. Find the right patient and medicine. Check the date, quantity handed out, and directions. **Needs capture** is where you start, but first confirm that you are on the right branch.
3. Choose **Reminder channel**. The choices are **WhatsApp**, **SMS**, **Phone**, and **Email**. Use only a choice the patient has agreed to for refill reminders.
4. Enter the wording checked by the pharmacist under **Urdu directions**. Click **Capture reminder**. The card shows English and Urdu directions, the quantity handed out, and the refill date. **Captured · not sent** means no one was contacted.
5. Check the card before using it. Click **Print card** to open the print dialog or **Download card** to save a copy.

![A saved English and Urdu medication card marked Captured, not sent, with Print card and Download card buttons](img/prescriptions-refill-card.png)

## What the messages mean

| On screen                                                                                                                                        | What to do                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Loading prescriptions**                                                                                                                        | Wait for the records.                                                                                                                                                                                   |
| **Prescriptions could not be loaded**                                                                                                            | Check the connection. Reload once it is back. Tell the owner if it still will not load.                                                                                                                 |
| **You do not have prescription access**                                                                                                          | Ask the owner to check that your account can use this screen. Reloading will not give you access.                                                                                                       |
| **[Name] added and selected for capture**                                                                                                        | Check that the correct patient or doctor now appears in the form.                                                                                                                                       |
| **A prescriber with this registration number is already in the directory.**                                                                      | Pick the existing doctor. Check the number before trying again.                                                                                                                                         |
| **Patient not added** or **Prescriber not added**                                                                                                | Read the reason above the button. Your entries stay in the form. Fix the problem and try again.                                                                                                         |
| **The patient passed from the counter is unavailable.**                                                                                          | Check who the prescription is for. Choose the right patient from the list. If they are not there, ask the pharmacist before adding anyone.                                                              |
| **Before you can capture this prescription**                                                                                                     | Follow the list below the message. Pick a patient and attach a picture. Add a missing patient or doctor above. Ask the owner about missing medicines or forms.                                          |
| **Choose a non-empty prescription image**, **Choose a file no larger than 5 MiB**, or **Use a JPEG, PNG or WebP with a matching file extension** | Choose another picture in one of the accepted formats. If the picture cannot be read, take or save a fresh copy.                                                                                        |
| **Provide a valid, single-frame PNG, JPEG or WebP image**                                                                                        | Use a still picture in one of those formats. If it is too large or will not open, take or save a smaller copy.                                                                                          |
| **No medicines match this search** or **This medicine has no medicine forms**                                                                    | Clear or change the search. If the correct medicine or form is still missing, ask the owner to have the list updated. Do not pick a substitute just to save the form.                                   |
| **A prescription can contain up to 30 lines**                                                                                                    | Remove an extra line if you need to replace it. If the prescription itself has more than 30 lines, stop and ask the pharmacist how to record it.                                                        |
| **Uploading attachment…** or **Attachment uploaded. Saving prescription…**                                                                       | Wait. The picture is saved first. The prescription is not confirmed yet.                                                                                                                                |
| **Valid until must be on or after valid from.**                                                                                                  | Check the dates against the prescription. Correct the entry and click **Retry capture**. Do not make up a date.                                                                                         |
| **Prescription image unavailable for this patient**                                                                                              | Check the selected patient. Choose the correct picture for that person and try again.                                                                                                                   |
| **Prescription not captured** or **Prescription not confirmed**                                                                                  | Read the reason and fix it. The form keeps your entries. If the picture already uploaded, it is kept for retry too. Use **Retry capture**. If you are unsure what saved, check the register first.      |
| **Prescription captured. Pharmacist review and dispensing consent still apply.**                                                                 | The record is saved. Check the register. Let the pharmacist handle the review and make sure the patient has agreed to dispensing.                                                                       |
| **Attachment saved**                                                                                                                             | Use **View saved attachment** with the file name to check the picture.                                                                                                                                  |
| **Prescription captured. Register refresh failed**                                                                                               | Reload to see the saved record. Do not enter it again.                                                                                                                                                  |
| **No prescriptions yet**                                                                                                                         | There is nothing in the register yet. Save the first prescription to start it.                                                                                                                          |
| **Dispensing permission required** or **No active pharmacy branch**                                                                              | Ask the owner to check your account and branch. Do not use another person's sign-in.                                                                                                                    |
| **No dispensed items yet**                                                                                                                       | There is nothing to base a reminder on. Check that the handout was recorded at the counter.                                                                                                             |
| **Reminder refused** because consent is missing                                                                                                  | Check whether the patient agreed to refill reminders by the chosen method. Ask the owner to have that choice recorded before you retry. Do not use agreement for dispensing as agreement for reminders. |
| **Reminder refused** because a signed pharmacist decision is missing                                                                             | Ask the pharmacist to check whether the review was signed for the item at the right branch.                                                                                                             |
| **Reminder refused** because the directions do not give a clear daily or hourly schedule                                                         | Ask the pharmacist to check the original directions. Do not guess or change the instructions to get a card.                                                                                             |
| **Reminder refused** because another branch handed out the medicine or the branch is not recorded                                                | Use the branch that handed it out if you work there. Otherwise ask that branch to handle it. If the branch is not recorded, ask the owner.                                                              |
| **Refill reminder captured. Nothing has been sent.** or **Captured · not sent**                                                                  | The card is saved. No message or call has been sent.                                                                                                                                                    |

## What to do when something goes wrong

- Before pressing a button again after a lost connection, check the register or refill card to see what saved.
- If you saved the wrong patient, picture, medicine, quantity, or dates, stop. Do not hand out medicine from that record. Tell the pharmacist or owner. This screen cannot change or remove a saved record.
- If a saved picture will not open, check that you are still signed in. Tell the owner if it still will not open. Do not put prescription photos in a shared folder or send them in a support message.
- If the medication card looks wrong, do not print or hand it out. Ask the pharmacist to check it. If printing fails, check the printer or use **Download card** for a local copy. Keep that copy private.

## What this screen cannot do

- It cannot read the picture and fill in the form for you. It does not fetch a picture from your messages.
- It cannot approve a prescription, hand out medicine, make a sale, or update stock.
- It has no controls to edit or delete saved prescriptions, change a saved card, or record the patient's agreement to reminders.
- It cannot send, schedule, or place a reminder by WhatsApp, text, phone, or email.

## Problems found

- **The wrong branch can show a reminder as needing capture.** As a pharmacist who works at two branches, save a reminder at the branch that handed out the medicine. Switch **Dispensing branch** to the other branch. The same handout shows **Needs capture**, even though the card already exists. Fill the form and click **Capture reminder**. The screen refuses it because another branch handed out the medicine. Switch back to see the card.
- **The saved message appears by the prescription form.** Save a refill reminder in **Refill support**. The new card appears there, but **Refill reminder captured. Nothing has been sent.** appears higher up, under **Capture prescription**. Look for **Captured · not sent** on the card instead.
