# Pharmacy counter

## What this screen is for

Use **Counter** to look up a medicine, make a bill, take payment, and give the customer a receipt. You can put an unpaid bill aside and pick it up later. You can also find a customer's receipt when they bring something back.

Check the branch at the top before you start. If you cannot see **Open bills** or **Returns**, look under **More**. The pictures show a practice shop.

## Who can use it

Sign in with your own shop account. Ask the owner to give you access to the branch where you work.

- Cashiers can open an empty drawer, make ordinary sales, take payment, and look up their own receipts at the counter.
- A manager or owner records any cash already in the drawer at the start of the shift. They also handle returns and refunds.
- Ask a pharmacist to handle medicine that needs a prescription or special approval. Do not use someone else's sign-in or PIN.

## Five things you do here

### 1. Open the drawer

1. Check that the branch and counter are yours.
2. Look in the drawer. If it is empty, type **0** in **Opening cash**. If it contains starting cash, ask a manager or owner to count and enter it.
3. Click **Open drawer**. Wait for **Drawer open** before you start a bill.

![The cashier's opening drawer screen, with the Opening cash field and Open drawer button](img/counter-open-drawer.png)

### 2. Find a medicine and add it to the bill

1. Scan the barcode or type the name in **Scan or search**.
2. Check the name, strength, and form against the item in your hand. If you see **Adds as**, choose **Pack**, **Strip**, or **Unit**. Not every item comes in every size.
3. Click the matching medicine to add one in the size you chose. If you did not choose a size, check what was added. To choose the size, quantity, or batch before adding, use the sliders button beside the result. It is called **Quantity or batch first** and includes the medicine name. Check the details and click **Add to cart**.
4. Check the item, size, quantity, and price in **Cart** before taking money. The price in the search list is for the whole pack.

For eligible loose units and strips, Counter uses open stock in the selected lot first. It automatically opens only as many packs as needed and records each opening. Medicines marked for whole packs only stay sealed.

**When a customer asks for something you cannot supply**

- If pressing **Enter** or scanning a barcode finds no match, check the name or barcode. Choose an outcome to record a genuine request. **Unknown** also saves it. Typing, choosing **Skip**, or pressing **Escape** saves nothing.
- If the medicine is listed but stock is short, use **Record shortage** for the quantity you cannot supply. You can choose an outcome afterwards.
- To enter a request separately, choose **Customer asked for it**, fill in the details, and click **Save request**.

![Synthetic medicine search with one matching result and its size and price](img/counter-search.png)

### 3. Put a bill aside and pick it up again

1. With an unpaid bill open, click **Hold**.
2. To bring that bill back, click **Resume**.
3. To pick from a list, click **Open bills**. The button may show a count. In **Open and held bills**, find the right bill and click **Resume** beside it. Check the items and total again before taking money.

![Open bills showing a held bill with its Resume button](img/counter-open-bills.png)

### 4. Take cash and print a receipt

1. Check the bill total. Click **Take payment**.
2. Select **Cash**. Check **Cash received** against what the customer handed you. Type the actual amount or use a matching quick amount. Check **Change**.
3. Click **Take payment** in the payment window. Wait for the receipt before handing over change.
4. In **Receipt preview**, scroll up if you cannot see **Print receipt**. Click **Print receipt** and finish printing in the window that opens. Back at the counter, click **Close** (×), then **Start next bill** when you are ready.

![Cash payment showing the amount received and the change to give](img/counter-payment.png)

![Receipt preview scrolled to the top, showing the Print receipt button](img/counter-receipt.png)

**Manual card, bank transfer, and wallet payments**

Check the approval on the card machine or confirm the money reached the shop’s account before recording payment.

- **Card.** Enter the last four card digits or terminal reference together with the approval code. Never enter the full card number. You can leave both fields blank if the branch has **Require payment details** off, the default.
- **Bank transfer.** Enter the bank reference if **Require payment details** is on. Otherwise the reference is optional.
- **Raast, JazzCash, and Easypaisa** have separate branch rules. Always enter the payer’s name. Enter the last 4–6 transaction ID digits unless the branch allows you to skip them for that wallet and you choose to do so.

After a manual card or bank transfer payment, staff with permission can attach, replace, or remove a photo until the business day closes. A photo cannot replace required details.

**Reading staff payment summaries**

New staff payment summaries show bank references in quotes. `Reference "Photo attached"` means someone typed those words as the bank reference. A separate **Photo attached** label means there is a photo on file.

**Older saved day-close reports** may show a bank reference without quotes. Someone could have typed **Photo attached** as the reference. Check the payment itself before relying on that label.

### 5. Find a receipt for a return

1. Click **Returns**. If you are a manager or owner, the button may read **Returns & refunds**.
2. Enter the number from the customer's receipt in **Receipt number**. Click **Find receipt**.
3. Choose the matching receipt. If more than one result appears, compare the counter and the bill details with the customer's receipt.
4. If you see **Ask a manager or owner to record this return**, note the receipt number and call them. Click **Got it** to close the message. Do not hand out cash yourself.

![Cashier receipt lookup showing the message to ask a manager or owner](img/counter-returns.png)

## What the messages mean

| What you see                                                               | What to do                                                                                                                                                                    |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Drawer closed**                                                          | Open the drawer first. Type **0** only if it is empty. Ask a manager or owner to enter any starting cash.                                                                     |
| **No open bill**                                                           | There is no bill on the screen. Add an item to start one, or use **Open bills** to find an unpaid one.                                                                        |
| **1 held**                                                                 | A bill was put aside on this counter. Use **Resume** to bring it back. Its stock is still set aside.                                                                          |
| **Still searching… Scanning the barcode is faster.**                       | Wait for a result or scan the barcode. Do not add an item until you can check the match.                                                                                      |
| **Nothing in this catalog matches …**                                      | Check the spelling or scan again. Press **Enter** for an unmatched name. Choose an outcome only if a customer asked for the item.                                             |
| **Not enough stock for this quantity**                                     | Check the pack, strip, or unit you picked and count what is on the shelf. Reduce the quantity or tell the manager about the shortage.                                         |
| **Prescription only**, **Only a pharmacist can sell …**, or a safety block | Stop. Call the pharmacist. Do not take payment or hand over the blocked item.                                                                                                 |
| **Paid · receipt …**                                                       | The payment was recorded. Use **Preview receipt** if you need to see it again. Do not charge the customer again.                                                              |
| **Payment is still unconfirmed**                                           | Do not take more money. Use **Check payment outcome** if it is offered. If you still cannot tell whether the payment went through, ask a manager.                             |
| **Offline** or **Sign-in not checked**                                     | The counter cannot check with the shop system. A price check is not a sale. If the screen says **Offline cash selling is off**, wait for the connection before making a sale. |
| **Day closed**                                                             | Stop. Ask the owner or a manager. You cannot start a new bill, take payment, or change the drawer while the day is closed.                                                    |

## What to do when something goes wrong

- **Wrong item or quantity.** Fix the line before taking money. To cancel an unpaid bill, click **Void**, choose the reason, and click **Void bill**. You cannot bring back a bill you voided. Removing a line before payment or voiding the unpaid bill returns units from opened packs to loose stock. Even if all the units come back, the pack stays open.
- **Search failed.** Click **Retry search**. If it still fails, check the connection and tell the manager. Do not pick a similar-looking medicine just to finish the bill.
- **Payment stopped or the screen froze.** Keep the bill open. Check for a receipt or use **Review payment status** if it is offered. If you are not sure what happened, ask a manager before trying again.
- **No printed receipt.** Finish or cancel in the print window first. If the window never opened, allow pop-ups for the shop site and retry **Print receipt**. If the printer is the problem, keep the receipt number for a reprint. Do not make a second sale.
- **Wrong branch, drawer, or staff name.** Stop before taking payment. Ask the manager to check which till and branch you should use.

## What this screen cannot do

- It cannot let a cashier record starting cash, approve their own restricted sale, or give a refund.
- It cannot make an expired, recalled, or set-aside batch safe to sell.
- It does not replace the stock screen for receiving goods, correcting shelf counts, or recording packs opened outside a sale.
- It cannot tell you the live shelf count from an offline price check. Offline sales depend on how the owner set up that counter.

## Problems found

**The closed drawer screen tells you to search, but there is no search box yet.**

1. Sign in as a cashier and open **Counter** on a till where the drawer is closed.
2. Look below the drawer form at **Start a bill**. It says to search for a medicine and add a line, but there is nowhere to type a medicine name.
3. Open the drawer. The **Scan or search** box then appears. Open the drawer before trying to scan or search.

**The search result does not label the price as a pack price.**

1. Open the drawer and search for **Fathomol** in the practice shop. The result shows **250.00**.
2. Choose **Unit** under **Adds as**. The result still shows **250.00**.
3. Click the medicine. **Cart** shows one tablet at **2.50**. Use the price on the bill when you quote a strip or loose unit.

**The receipt can open with the print button out of view.**

1. Take cash for a bill where change is due.
2. When **Receipt preview** opens, it can show **Change due** and the receipt details but leave **Print receipt** out of view.
3. Scroll up inside **Receipt preview**. **Print receipt** is next to **Language** and **Format**.
