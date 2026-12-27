# Customer orders

## What this screen is for

Use this screen to take orders for items that do not need a prescription. You can set them aside for pickup at the shop or send them with a staff runner. You can also handle requests from the customer app.

From **Sell**, open **Counter**, then choose **Customer orders**. The **Branch** at the top is for customer app requests. **Fulfilling branch** below it is for the stock list and order queue. Check both if you switch shops.

The pictures in this guide use a practice shop and made-up orders.

![Customer orders screen with the customer app, stock list and basket](img/orders-overview.png)

## Who can use it

The owner and staff set up to handle orders can work the queue. Staff work at the branches the owner has assigned to them. If you see **Your orders** instead of **Branch fulfilment queue**, check the branch first. If you still cannot see the shop's queue, ask the owner to check your setup.

A pharmacist decides refill and prescription photo requests. Counter staff who can record payments confirm money actually received. A manager or owner handles returns that need a refund or that were already sold.

## Five things you do here

### 1. Take an order for a customer

1. Choose the **Fulfilling branch**. Under **Ordering for customer**, choose the right customer. Check the last four digits of the phone number if shown.
2. Search for the item in **Search OTC products**. Check the pack size and price. Choose **Add** once for each pack. **Remove** takes out the whole line. To reduce the number, remove the line and add the right number again.
3. In **Order proposal**, choose **Collect** or **Deliver**. For delivery, fill in **Delivery address** and **City**. Add **Delivery instructions** if needed.
4. Choose the **Intended payment method**. Check the basket and total. Choose **Place order**.
5. Look for the new order in **Branch fulfilment queue**. The stock is held for now. The shop has not accepted the order or taken payment yet.

![An order proposal with one pack, pickup selected and cash planned](img/orders-proposal.png)

### 2. Accept, pack and hand off an order

1. In **Branch fulfilment queue**, find the right card. Check the customer, branch, items and pickup or delivery details.
2. If no prescription is attached, enter a short reason before choosing **Accept proposal** or **Accept and reserve**. For example, “All items are over the counter.” Keep patient details out of the reason. Staff can see the reason in the order history. Choose **Start packing** when you begin packing.
3. For a pickup, choose **Mark ready** once the package is ready.
4. For a delivery, choose the person under **Assigned runner**. Choose **Send with runner** when you hand the package to them. Check that the card shows the runner's name.

For a shop order that requires a prescription, a branch pharmacist must open and check the uploaded image before choosing **Approve and reserve**. A reason cannot replace this review. You can still decline or cancel an order without entering a prescription reason.

![A new order waiting for staff to accept, cancel or let the hold expire](img/orders-queue.png)

### 3. Open the bill and finish the order

1. On a pickup marked ready or a delivery sent with a runner, choose **Start counter sale**. This opens a bill for the order. It does not take payment.
2. Choose **Open linked counter sale**. Check that it's the right bill. Finish the sale at **Counter** using **Take payment** when it is time to record payment. Do not make a separate bill for the same order.
3. For cash on delivery, also record what the runner collected and what the cashier received. The full amount due must be handed over before you can finish the order.
4. Return to **Customer orders**. On the same card, choose **Complete order** when the customer has received the goods and the bill is finished. Check that the card says **COMPLETED**.

### 4. Deal with a cancelled order or a delivery problem

1. On an order that is still waiting, accepted or being packed, choose **Cancel** if it will not go ahead. This releases the stock. If the hold has run out, choose **Expire if due** instead. Use the time shown after **Reservation expires**.
2. On an order that is ready, sent out or completed, open **Delivery custody and reconciliation** to record what happened. If the delivery did not go ahead, choose **Customer refused** or **Delivery failed** under **Evidence action**, as appropriate.
3. For cash on delivery, open the linked bill first. The assigned runner uses **Runner collected COD** to record the cash they took. The person taking the cash from the runner uses **Cashier received remittance** and needs an open drawer. That must be a different person. Enter the cash actually handled, not the quoted price.
4. Fill in **Evidence reference** and **Operation key (reuse for retry)**. Ask the manager for any drawer or return details the form asks for. Choose **Record custody evidence**. If you cannot tell whether it saved, use the same key and the same details when you try again. Do not enter it as a new record.
5. If cash is missing, choose **Record current cash variance** and tell the manager. If cash was given back, the runner uses **Runner returned cash to customer**. When goods come back, keep them apart from stock for sale. Ask a manager to handle **Branch received physical goods** if a refund or return of sold goods is needed.

![A delivery card with the runner's name and the form for recording what happened](img/orders-delivery.png)

### 5. Help customers use the app and handle their requests

1. In **Customer app requests**, choose the **Branch** and **Customer**. Choose **Create app link**. When the shop can send sign-in codes, use **Copy link** or **Share on WhatsApp**. Send it only to that customer. Creating a link does not send it.
2. For a prescription photo, choose **View prescription photo** and pass the request to the pharmacist. The pharmacist reviews it, then chooses **Verify** or **Reject**. The pharmacist also decides refill requests.
3. For a **Raast khata payment** (a payment toward a shop account), check the amount and reference against the money received in the shop's account. Only then choose **Confirm payment**. If you cannot match it, do not confirm it. Ask the cashier or manager to check.
4. Use **Refill program** if you need to work on repeat refills. It opens a different screen.

## What the messages mean

| Message on screen                                                                                                                              | What to do                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Checking branch stock…**, **Loading orders…**, or **Loading customer requests…**                                                             | Wait for the list before you act.                                                                                                                                                  |
| **No non-prescription, saleable item with available stock matches this branch and search.**                                                    | Check the branch, clear the search or try a shorter name. Do not promise stock you cannot see.                                                                                     |
| **No customer orders at this branch.** or **No customer requests are waiting.**                                                                | Check the branch in that part of the screen. If it is right, there is nothing in that list to work on.                                                                             |
| **PROPOSED**, **ACCEPTED**, or **PACKING**                                                                                                     | A new order is waiting for someone to accept, pack or get it ready. Check the time the stock is held until.                                                                        |
| **READY_FOR_COLLECTION** or **OUT_FOR_DELIVERY**                                                                                               | The order is ready for pickup or is with its runner. The bill still needs to be finished.                                                                                          |
| **COMPLETED**, **CANCELLED**, **EXPIRED**, or **RETURNED**                                                                                     | The order is finished, stopped, past its hold time and released, or returned. Check the past steps if you need to know what happened.                                              |
| **Order proposed and branch stock reserved.**                                                                                                  | The order is saved and the packs are held. Find the card and accept the proposal before packing.                                                                                   |
| **That item is not available for customer ordering.** or **Stock changed before placement. Review the basket and try again.**                  | Check stock again. Remove anything you cannot supply. Confirm any changes with the customer.                                                                                       |
| **That order has already moved to another stage. Refresh and try again.**                                                                      | Refresh and check the card. If you just chose **Expire if due**, also check the hold time. This message can appear before the hold is due.                                         |
| **Assign a staff runner before dispatch.**                                                                                                     | Choose a runner under **Assigned runner**. Ask the manager if you cannot find the person.                                                                                          |
| **Counter sale … is ready for the intended … tender.**                                                                                         | A bill is ready for the planned way of paying. No payment has been taken. Choose **Open linked counter sale**.                                                                     |
| **Today's business day is closed, so no counter sale can be started.**                                                                         | Ask the owner or manager to check **Day close**. Do not start a separate bill.                                                                                                     |
| **Complete the linked counter sale before completing this order.**                                                                             | Check the bill in **Counter**. For cash delivery, also check that all the cash due was handed over and recorded. If the delivery failed or was refused, handle the return instead. |
| **Enter an amount more than 0, for example 125.50.**                                                                                           | Enter the actual amount of cash. If no cash changed hands, do not record a cash amount.                                                                                            |
| **Recorded** or **Already recorded**, followed by cash totals                                                                                  | Check how much was collected, handed over and is still with the runner. **Already recorded** means the same entry was saved earlier. Do not record it again.                       |
| **Codes cannot be sent yet: set up WhatsApp first**                                                                                            | Ask the owner to fix sign-in setup before promising a customer they can sign in. Do not send the link yet.                                                                         |
| **Ask pharmacy staff to link this sign-in to your customer account.**                                                                          | If you are taking an order as staff, check that you can see the shop queue and that you picked the customer. Ask the owner to check if it still fails.                             |
| **Add a phone number to this customer’s patient record first.**                                                                                | Ask the person who looks after customer records to add the correct number. Then try again.                                                                                         |
| **That customer is no longer active.**                                                                                                         | Check the customer with the manager. Do not choose another customer just to get past the message.                                                                                  |
| **Your role cannot decide this request.**                                                                                                      | Pass the request to the pharmacist or cashier, depending on what it is.                                                                                                            |
| **Open the business day before recording a payment.** or **Payments use today’s business date only. Refresh and try again.**                   | Refresh the page. If today is closed, ask the owner or manager to check **Day close**.                                                                                             |
| **Needs pharmacist** or **A pharmacist decides this.**                                                                                         | Pass the request to the pharmacist.                                                                                                                                                |
| **Check merchant account** or **The counter confirms this.**                                                                                   | Ask the cashier to match the payment against the shop's account. Do not rely on the customer's message alone.                                                                      |
| **Request verified.**, **Request rejected.**, or **Payment recorded**                                                                          | Your decision was saved. The request leaves the waiting list. A recorded payment shows a receipt reference.                                                                        |
| **This request was already decided. Refresh the queue.**                                                                                       | Refresh the page. Do not act on a request that has already been dealt with.                                                                                                        |
| **Catalog could not be loaded.**, **Customer requests could not be loaded. Refresh to try again.**, or **Ordering is temporarily unavailable** | Choose **Try again** if shown. Otherwise refresh the page. If it still fails, tell the manager.                                                                                    |

## What to do when something goes wrong

- If **Place order** is grey, check the branch, customer and basket. For **Deliver**, check the address and city too.
- If you do not know whether a step saved, check the card and its list of past steps before trying again. Look for a linked bill before starting another one. For a record about delivery or cash, retry with the same details and key.
- If stock is no longer held or the pack cannot be supplied, stop and check with the manager. Do not hand out a different item without checking with the customer first.
- If cash does not add up, stop and tell the manager. Keep returned goods apart from goods for sale.
- If a message is unclear or an expected button is missing, note the branch, order number and exact message for the manager. Keep customer names, addresses and photos out of messages to support.

## What this screen cannot do

- It does not take online payments. The planned way of paying is not proof of payment.
- It does not sell loose units or let you add prescription-only items from the stock list. A prescription photo request goes to a pharmacist.
- It does not book an outside courier. Delivery here is with a staff runner.
- It does not let you edit a placed basket. **Cancel** and **Expire if due** are not offered once the order is marked ready or sent with a runner. Ask the manager to handle a change at that stage.
- It does not send a sign-in link just because you chose **Create app link**. It does not send the customer a sign-in code from this screen.

## Problems found

### Expiring a hold too soon gives the wrong reason

1. Place an order and leave it waiting for acceptance.
2. Before the time shown after **Reservation expires**, choose **Expire if due**.
3. The screen says the order has moved to another stage. The order is still waiting for acceptance. The hold just isn't due yet.

### Link creation is offered when codes cannot be sent

1. Open **Customer app requests** at a branch showing **Codes cannot be sent yet: set up WhatsApp first**.
2. Choose a customer with a phone number and choose **Create app link**.
3. The screen still offers **Copy link** and **Share on WhatsApp** and says the customer signs in with a code sent to their phone. The warning means the shop cannot send that code yet. Don't share the link until the owner fixes the setup.

### The drawer field is not just for refunds

1. On an order sent with a runner, open **Delivery custody and reconciliation**.
2. Under **Evidence action**, choose **Cashier received remittance**.
3. **Open drawer device ID (required for cash refunds)** is also required for this cash handover. Ask the manager for the details of the open drawer.

### A failed delivery still offers to start a bill

1. Send an order with a runner. Do not start the bill yet.
2. Open **Delivery custody and reconciliation**, choose **Delivery failed**, fill in the reference and key, then choose **Record custody evidence**.
3. **Start counter sale** still appears. If you choose it, the screen says the order has moved to another stage and does not open a bill. Handle the failed delivery instead.
