# Substitution

## What this screen is for

Use **Substitution** to record what was prescribed, what you supplied instead,
why you made the change, and what you told the patient. Start with a
prescription line that has already been sent for pharmacist review.

## Who can use it

Staff set up to dispense can record a change for the lines they can access.
Staff set up only to check medicine safety can open the list, but cannot save
a change. Some staff can see the medicine but not the patient’s name. If you
can’t tell which line is yours, ask the pharmacist on duty. Don’t guess.

## Five things to do here

### 1. Open Substitution

1. Sign in to your pharmacy.
2. Open **Dispense**, then choose **Substitution**. If **Substitution** is
   already shown on its own, choose it there.

### 2. Find the right prescription line

1. Open **Prescription line**. It starts at **Select patient and medicine**,
   or **Select medicine** if patient names are hidden.
2. Choose the matching line. Check the receipt and line number, the medicine and, when shown, the patient’s name.
3. Read **Prescribed presentation**. This is the version on the prescription.
   You can’t change it here.

![The Prescription line list with made-up entries](img/substitution-choose-line.png)

### 3. Choose what you supplied

1. Open **Supplied presentation**. It starts at **Select supplied presentation**.
2. Choose the version you supplied. It must be different from the one under
   **Prescribed presentation**.
3. If the right version is missing, stop. Ask the pharmacist on duty before
   you go any further. Don’t choose the closest match.

### 4. Write down why you made the change and what you said

1. In **Equivalence basis**, write why the version you supplied was a suitable
   match. Note what you checked, such as the strength and form.
2. In **Governing rule reference**, write the rule or approval you relied on.
   If you don’t know it, ask the pharmacist on duty.
3. In **Patient communication**, write what you explained and how the patient
   responded.
4. Tick **Patient communication was acknowledged** only after the patient
   has acknowledged the conversation.

### 5. Save and check

1. Check the prescription line, both versions, and all three written fields.
2. Click **Record substitution** once.
3. Wait for **Substitution evidence recorded.** This means your note was saved.
   If you don’t see it, don’t assume the save worked.

![The completed form and its saved message using made-up entries](img/substitution-recorded.png)

## What the messages mean

| What you see                                            | What to do                                                                                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Loading eligible lines**                              | Wait for the list to open. If it stays on this message, reload once.                                                                                            |
| **Choose a prescription line**                          | Open **Prescription line** and choose an entry to see the form. If there is nothing to choose, check that the line was sent for pharmacist review.              |
| **Patient names are hidden.**                           | You can see the medicine but not who it is for. Ask the pharmacist on duty if you can’t identify the right line.                                                |
| **Bill unavailable**                                    | Choose a line with a linked bill. Ask the pharmacist on duty if you cannot find it.                                                                             |
| **Review only**                                         | You can look at the list, but you can’t save. Ask the pharmacist on duty to record the change.                                                                  |
| **You do not have substitution access**                 | This screen is not open to you. Ask the owner or the person who sets up staff accounts.                                                                         |
| **Substitution workspace could not be loaded**          | Reload once. If the message returns, tell the owner what it says.                                                                                               |
| **Please select an item in the list.**                  | Choose a version under **Supplied presentation**, then try again.                                                                                               |
| **Recording…**                                          | The save is in progress. Wait for the result.                                                                                                                   |
| **Substitution evidence recorded.**                     | Your note was saved. Do not click **Record substitution** again for that line.                                                                                  |
| **Something went wrong on our side. Please try again.** | The note was not saved. Check that the supplied version differs from the prescribed one. If it already differs, ask the pharmacist on duty before trying again. |
| **A record with these details already exists.**         | A note is already on file for this line. Stop. Don’t try to save it again.                                                                                      |

## What to do when something goes wrong

- If you can’t find the line, check that you are in the right pharmacy. Ask the
  pharmacist on duty to check the line and branch. Don’t use another line.
- If **Record substitution** is grey, check whether the patient acknowledged
  the conversation. Leave it unticked if they did not. If the screen points to
  an empty field, fill it in before trying again.
- Before choosing another line, save any notes you want to keep. Switching lines
  clears the form.
- If you’re not sure whether a note saved, ask the pharmacist on duty to check
  before you try again. When reporting a problem, share the message through
  your shop’s usual help channel. Leave patient details out of the report.

## What this screen cannot do

- It doesn’t tell you whether a change is suitable or allowed. The pharmacist
  must check that before recording it.
- It doesn’t create a prescription, send a message to the patient, sign off a
  pharmacist check, or finish a sale.
- It doesn’t show a list of saved notes or offer a way to change or remove one.

## Known issues

Use a training pharmacy with made-up entries to check this issue.

### The prescribed version is offered as a replacement

1. Choose a **Prescription line** and read **Prescribed presentation**.
2. Pick that same version in **Supplied presentation**. Fill in all three
   written fields and tick **Patient communication was acknowledged**.
3. Click **Record substitution**. Nothing saves. The screen says
   **Something went wrong on our side. Please try again.** It doesn’t say
   that the two versions must differ.
