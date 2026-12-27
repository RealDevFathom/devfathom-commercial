# Inventory staff guide

## What this screen is for

Open **Stock**, then **Inventory**. This screen shows what your branch has, where it is, and which batches expire first. It also lets you record work that changes the stock record. Start by checking **Working branch**. The figures at the top are for that branch, not the whole shop group.

The pictures show a practice pharmacy. Its medicines, staff and stock are made up.

![Inventory showing the working branch, stock totals and the first batch](img/inventory-overview.png)

## Who can use it

Use your own sign-in. The owner and staff who look after stock can use Inventory when the shop has it set up and the owner has given them access. Staff normally see only the active branches they are assigned to. If **Inventory** is missing, or you cannot see your branch, ask the owner.

Seeing a button does not mean you can use it. Let your manager handle any change you have not been asked to make. Some work needs a second staff member. Ask the person in charge of medicine safety to handle recalls and safety holds.

## Scan a pack label

1. Choose your branch in **Stock → Inventory**. Under **Batches by earliest expiry**, select **Scan pack label**. Staff with Manage stock access can scan.
2. Choose **Take photo** on a phone or **Choose photo** for a JPEG, PNG or WebP image. Use one pack, keep it flat and avoid glare. Include the printed digits under the barcode. Keep patient information out of the picture.
3. Check the batch or lot, expiry, printed retail price per pack in PKR and GTIN against the photo. Correct any misread text. A month-only expiry stays a month. Leave unclear details blank. A GTIN must pass its check digit before you can search by it.
4. Choose **Search by batch** or **Search by GTIN** to filter the current branch and location. Check the medicine and pack on the result. **Copy details** copies the reviewed text. Scanning leaves prices and quantities unchanged.

For a lot under **Stock → Expiry board → Batch or expiry not recorded**, scan on that lot's row. Check the medicine and pack, confirm the match, then choose **Fill missing fields**. Review the row and press **Record** separately. The scan never replaces an existing batch or expiry.

This reader handles printed English labels. Continue using **Goods in** for supplier deliveries and the 2D code on each serialized pack. If scanning is unavailable, enter the values by hand.

## Five things you do here

### 1. Find a batch and record an opened pack

1. Under **Working branch**, choose **Branch** and select **Open branch**.
2. In **Lots by earliest expiry**, match **Medicine / batch** and **Location** to the pack in your hand. Check **Expiry**. The soonest expiry is listed first. Read the numbers next to **sealed** and **loose** to see how the stock is actually packed.
3. If you are opening sealed packs, choose **Break pack** on that row. Enter the number in **Sealed packs to open**, then select **Review break**.
4. Check the new sealed and loose numbers. Choose **Back** if the number is wrong. Otherwise choose **Confirm break pack**. Wait for the record to update. The total units should stay the same.

![Pack opening review showing the sealed and loose counts before confirmation](img/inventory-break-pack.png)

### 2. Count stock on the shelf

1. Under **Physical count**, choose **Lot and location**. Count the stock on that shelf. Enter **Counted sealed packs** and **Counted loose units** separately.
2. Use the **Variance threshold** your manager gives you. This is the difference in units above which a second person normally has to confirm the count. Choose **Freeze count scope** to save the count for review.
3. Find the saved count below the form. If there is a difference, recount and fill in **Variance reason**. The person checking the count selects **Approve count** or **Co-authorize variance**, whichever is shown. If you made the count and it needs a second check, ask another person who can approve counts. Only an eligible solo worker can use **Your PIN, if you work alone**.
4. If you use **Daily cycle count**, count each listed shelf spot without first looking up what the screen expects. Enter the sealed packs and loose units for each row. Select **Submit counted stock**, then have the saved count checked under **Physical count**. Saving is not approval.

![Physical count form and a saved count ready for approval](img/inventory-count.png)

### 3. Record a fridge temperature

1. In **Locations**, go to **Manual temperature log**. If the fridge is not listed, ask the manager to set it up. They enter **Name** and **Code**, choose **Fridge** under **Storage type**, tick **Validated cold-chain zone**, enter the shop's approved **Minimum °C** and **Maximum °C**, and select **Create location**.
2. Choose the fridge under **Validated zone**. Enter the measured temperature in **Reading °C**. Select **Record manual reading**.
3. Check the newest reading. If it says **Out of range**, tell the person responsible for medicine safety. Follow your shop's instructions before using the affected stock.

![Demo fridge log showing readings in and out of range](img/inventory-temperature.png)

### 4. Send stock to another branch or receive it

1. Ask the owner to check the switch on **Stock transfers** (`/pharmacy/inventory/transfers`). Transfers are for active, licensed branches of the same owner. Do not use them for controlled medicines.
2. Open the sending branch with **Open branch**. Under **Inter-branch transfers**, choose **Stock** and **Destination branch and location**. Enter **Units**, not the number of packs. Select **Allocate transfer**.
3. Have a second staff member who can check transfers open the sending branch and select **Approve**. Select **Dispatch** when the stock actually leaves. If you work alone, use **Stock transfers** for the solo approval step. The **Approve** button on Inventory does not ask for a PIN.
4. At the receiving branch, use **Open branch** to switch to that branch. Check the batch and count the delivery. Choose **Receive remaining** only if all the remaining units arrived. If any are missing or damaged, stop and use **Stock transfers** or ask your manager. Do not record stock you did not get.

### 5. Check what needs attention soon

1. Look at **Near-expiry and return windows**. A batch can be in more than one date box. Do not add the boxes together.
2. Select **Act on expiring stock** to open the **Expiry board**. Match the medicine, batch and location before deciding what to do. A return note on Inventory does not mean the stock has been sent back.
3. Select **Back to inventory**, then **Refresh signals** under **Stock action centre**. Read the reminder, its due date and why it was raised.
4. Choose **Acknowledge** to mark an open reminder as seen. To put it off for one day, enter a **Snooze reason** and select **Snooze**. If it no longer applies, enter a **Dismissal reason** and select **Dismiss**. If you need a buying draft and **Draft requisition** is shown, use it. It does not place an order.

## What the messages mean

| What you see                                                                                                                                      | What to do                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Inventory action completed.**                                                                                                                   | The save went through. Check the right batch, count, reading or transfer changed before moving on.                                                                                                               |
| **The inventory action could not be completed. Review the fields and try again.**                                                                 | Check the selected branch, fields and current stock. Check whether the step needs another person. If all looks right, ask the manager. Do not keep pressing the button.                                          |
| **Inventory module unavailable**, **Permission required**, **Branch assignment required**, or **You don’t have inventory access — ask an owner.** | Ask the owner to check the shop setup, your access and your branch. **Create an active branch first** means the shop still needs a branch set up.                                                                |
| **No available lots yet** or **No available received stock to count at this branch.**                                                             | Check **Working branch** first. For a new shop, the manager can use **Set up medicines and packs** or **Import opening stock**. For a supplier delivery, use **Receive supplier delivery** or **Receive stock**. |
| **No sealed packs available** or **Only … sealed packs are available.**                                                                           | Recheck the shelf. Choose a whole number no higher than the sealed stock shown. If the batch is expired, has no expiry, or is blocked, do not open it for sale.                                                  |
| **Recording pack break. Wait for confirmation.** / **Pack break recorded**                                                                        | Wait. Once recorded, check that the sealed count fell and the loose count rose without changing the total.                                                                                                       |
| **Stock changed**, **Pack break rejected**, or **No packs opened**                                                                                | Read the rest of the message. Refresh Inventory and check the shelf and record before trying anything again.                                                                                                     |
| **Outcome unknown. Do not submit another pack break.**                                                                                            | Stop. Keep the reference shown and ask your manager to check the stock history before you try again.                                                                                                             |
| **Open**, **Awaiting coauth**, or **Approved** on a count                                                                                         | **Open** is waiting for approval. **Awaiting coauth** needs a second check or the eligible solo check. **Approved** means it is done.                                                                            |
| **Create a validated cold-chain zone before recording temperatures.** / **In range** / **Out of range**                                           | Ask the manager to set up the fridge if needed. An in-range reading is within the saved limits. An out-of-range reading needs a stock safety check.                                                              |
| **Transfers need available stock and a second active branch.**                                                                                    | Check that the sending branch has stock and the other branch has a receiving location. Ask the owner to check that transfers are on.                                                                             |
| **Allocated**, **Approved**, **Dispatched**, or **Received** on a transfer                                                                        | These mean set aside, checked, sent and received. **Partially received** means some units are still outstanding. Check what actually arrived.                                                                    |
| **Inventory hold**, **Safety hold**, or **Recall hold**                                                                                           | Do not sell the held units. Ask the manager or the person who handles medicine safety. **Release manual hold** is not for recalled units.                                                                        |
| **Return claim reserved** or **No reserved return claim**                                                                                         | The first means a return claim has been set aside. The second does not say a return is impossible. Check with the person who deals with the supplier.                                                            |
| **No actionable stock signals.** / **Stale**                                                                                                      | There is nothing current to act on, or a reminder is out of date. Use **Refresh signals** after new stock or other changes have been recorded.                                                                   |

## What to do when something goes wrong

- If **Inventory could not load** appears, check your connection and select **Try again**.
- If a save disappears or you lose the connection, check the record before submitting again. Note the branch, medicine, batch, location, amount and message for your manager. Do not share anyone's PIN.
- If the shelf and the screen disagree, check the branch, batch and location and count again. Do not enter a made-up count or record a write-off to clear a mismatch.
- Keep damaged, expired, recalled or suspect stock out of sale. Ask the person in charge. **Record write-off** asks for a witness, their PIN, an **Evidence reference** and a **Reason**. The witness enters their own PIN. For a recall alert, use **Review DRAP recall alerts** and follow the shop's recall steps. Closing a notice is not the same as releasing the stock.

## What this screen cannot do

- It does not sell or dispense medicine. Use the **Counter** or the shop's dispensing screen.
- It does not receive supplier deliveries or place supplier orders from the stock list. It can open the receiving page or start a buying draft.
- It does not print directly. **Shelf labels** or **Print labels** opens **Shelf and price labels**. **Imported stock references** opens the list of past opening-stock imports.
- It does not turn transfers on, enter a smaller quantity in **Receive remaining**, or clear a recall hold with **Release manual hold**.

## Problems found

1. **Allocate transfer** is shown even when transfers are off. With stock and a second active branch that has a receiving location, leave transfers off. On Inventory choose the stock, destination and units, then select **Allocate transfer**. It shows the general “inventory action could not be completed” message. The separate Transfers screen says transfers are off. Ask the owner to check there if this happens.
2. **Counts awaiting approval** can show zero when a count is still waiting. Open a branch with no counts waiting for a second check. Under **Physical count**, enter a count that matches the shelf record and select **Freeze count scope**. The saved count says **Open** and offers **Approve count**, but the number at the top stays at zero. Check **Physical count** for open counts instead of relying on that number.
