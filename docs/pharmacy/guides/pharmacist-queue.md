# Pharmacist queue

## What this screen is for

Use the **Pharmacist queue** to review medicines sent from the **Counter** for a pharmacist's check. You work on one medicine at a time. A review note is not a sign-off.

Open **Dispense**, then **Pharmacist queue**. Under **Waiting**, start with the oldest request that still needs a decision. The rows are numbered in request order. Each row shows the medicine and, when available, the patient's name. Select the row and check **Patient**, **Prescriber** and **Directions** before you act. The notes above the buttons show what has already been recorded for that item.

The pictures in this guide use made-up practice records.

![The numbered Waiting list, the details for the selected medicine and the six review buttons](img/pharmacist-queue-waiting.png)

## Who can use it

Use your own account. This screen is for pharmacists set up to review medicines at their branch. A cashier who is not set up to do pharmacist reviews cannot use it. If you asked for the review yourself, this screen gives you no decision buttons for that item. Ask another pharmacist at the branch to review it.

## Five things you do here

### 1. Record that you checked a medicine

1. Select the medicine under **Waiting**. Check the patient, prescriber and directions against the prescription.
2. Click **Verify**, then **Confirm verify**.
3. Look for **VERIFY** and **Recorded** in the review notes. This does not sign the item.

### 2. Ask for more information

1. Select the medicine and click **Clarify**.
2. In **Note back to counter**, write what the Counter needs to check. Click **Confirm clarify**.
3. Check that **CLARIFY** and your note appear above the buttons. Tell the Counter what you need. Leave the item unsigned while you wait for an answer.

### 3. Record a refusal

1. Select the medicine and click **Refuse**.
2. Fill in **Refusal reason**. Click **Confirm refuse**.
3. Check that **REFUSE** and your reason appear above the buttons. Tell the Counter not to supply the medicine. Do not click **Sign** just to move on.

### 4. Record an exception

1. Check with the pharmacist in charge if you are unsure whether an exception is allowed.
2. Select the medicine and click **Override**. Fill in **Override reason**.
3. Click **Confirm override**. Check that **OVERRIDE** and the reason appear above the buttons. This does not sign the item. If a second signature is needed, ask the pharmacist in charge how to arrange it. Do not treat the exception as a release.

### 5. Record advice and sign when ready

1. Select the medicine and click **Counsel** after speaking to the patient.
2. Tick each box only when it is true. The boxes say **Directions and duration explained**, **Key risks and storage explained** and **Patient questions answered**.
3. Click **Confirm counsel**. Look for **Counselling checklist completed.** in the review notes.
4. If the review is complete and the medicine can be supplied, click **Sign**, then **Confirm sign**.
5. Look for **SIGNED** and **Signed release**. Tell the Counter the review is signed. Do not sign again just because the item is still listed under **Waiting**.

![The three counselling boxes ticked and Confirm counsel ready to use](img/pharmacist-queue-counselling.png)

## What the messages mean

| What you see                                       | What to do                                                                                                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Loading review queue**                           | Wait for the list. If it does not appear, reload the page.                                                                                                                           |
| **Queue clear**                                    | This screen has no items for you to review. Use **Go to Counter** to return to the Counter. If you expected a request, check with the Counter that it was sent for the right branch. |
| **IN REVIEW**                                      | No signature is shown. Read the notes before deciding what to do. An item with **CLARIFY** or **REFUSE** can still say **IN REVIEW**.                                                |
| **SIGNED** or **Signed release**                   | The signature was recorded. Do not use the **Waiting** list alone to decide what still needs signing.                                                                                |
| **Recording…**                                     | The screen is saving your decision. Wait. The buttons and the list may be locked until it finishes.                                                                                  |
| **Discard this review draft?**                     | You picked another item before saving. Click **Stay** to keep working on this draft. Click **Discard and switch** to drop the unsaved reason or ticks and open the other item.       |
| **You do not have pharmacist review access**       | Ask the shop owner to check how your account is set up. Do not use someone else's account.                                                                                           |
| **Segregation of duties**                          | You requested this review yourself. Ask another pharmacist at the branch to review it.                                                                                               |
| The **Override** note about a second signature     | Some exceptions need another pharmacist to sign. The **Confirm override** button only records the exception.                                                                         |
| **Selected review is no longer in the queue**      | If the screen says it is still saving, wait. Otherwise, choose a waiting item. You cannot add another decision to the old item from this view.                                       |
| **Review queue could not be loaded**               | Reload the page. If it still fails, tell the person in charge what the screen says.                                                                                                  |
| **Decision recorded. The queue could not refresh** | The decision was saved. Reload before doing the next review. Do not send the same decision again.                                                                                    |

## When something goes wrong

- If the patient, medicine or directions do not match, stop. Use **Clarify** and check with the Counter. Do not sign until the details are clear.
- If a **Confirm** button stays grey, check that you entered a reason for **Clarify**, **Refuse** or **Override**. For **Counsel**, check that all three boxes are ticked.
- If saving fails or you are unsure whether it worked, reload and open the same item. Check the review notes before trying again. If you cannot tell what was saved, ask the pharmacist in charge before the Counter supplies anything.
- If the screen says you are not active or are not assigned to the branch, ask the shop owner to check your account or ask a pharmacist working at that branch to take over.
- If you saved the wrong decision, tell the pharmacist in charge and the Counter straight away. There is no undo button here.

## What this screen cannot do

- It does not start a sale or let you send a new item for review. Start the sale at the **Counter**.
- It does not fix a prescription, change the medicine on a bill, take payment or hand over medicine.
- It does not let you sign your own request from here, undo a saved decision or move an item out of **Waiting** by hand.
- It does not show a separate step for collecting a second signature after **Override**. Ask the pharmacist in charge if one is needed.

## Problems found

Use practice records to repeat these steps.

### A signed item still appears under Waiting

1. Open a review requested by someone else. When the item is ready to release, click **Sign**, then **Confirm sign**.
2. Check that **SIGNED** and **Signed release** appear. Reload the page.
3. The same item is still under **Waiting**. Check the label and notes before acting on any row in that list.

![The signed medicine still listed under Waiting after a reload](img/pharmacist-queue-signed-still-waiting.png)

### A refused item still looks open

1. Open a review requested by someone else. Click **Refuse**, enter a **Refusal reason**, and click **Confirm refuse**.
2. The review notes show **REFUSE**, but the item is still under **Waiting**, still says **IN REVIEW**, and still shows **Sign**. Use the refusal in the notes. Do not sign a refused item to clear it.

### The reminder about a second signature gives no next step

1. Open a review requested by someone else and click **Override**.
2. Read the reminder below **Confirm override**. It says a second signature may be needed, but there is no separate button here to request one. Ask the pharmacist in charge before release.
