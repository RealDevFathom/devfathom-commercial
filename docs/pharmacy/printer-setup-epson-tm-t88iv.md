# Set up an Epson TM-T88IV at the pharmacy counter

## Start with one Windows counter and USB

1. Switch the printer off. Plug a compatible Epson-style cash drawer into the socket marked **DK**. Keep phone lines and network cables out of this socket. Unlock the drawer for the opening test.
2. Load an 80 mm thermal roll so the paper feeds from underneath. Pull a short length over the front edge and close the lid.
3. Install the Epson Windows printer driver for the TM-T88IV. Choose USB and connect the USB cable to the counter PC when the installer asks. Power on the printer. In Windows **Printers & scanners**, open its printer properties, note the queue name and print a test page. Check that the text is dark and fits the roll.
4. In **Pharmacy → Printer settings**, select the branch and the 80 mm thermal receipt format. Have your administrator enroll the pharmacy print bridge on the PC that owns the Windows queue. Use the same printer ID in the branch configuration and the bridge's allowed printer list. For a Windows queue named `Front Till`, enter `queue:///Front%20Till`. Keep the bridge running while the counter is open.
5. Print a sample from printer settings and check the paper width. For the raw bridge path, send a synthetic training receipt from the training counter and match its number to the paper. A Windows test page alone checks only the Windows queue. If delivery is uncertain, look for the slip before retrying.

## Share the printer using a UB-E04 Ethernet card

1. Finish pending jobs and switch the printer off. Unplug the power supply and cables. Confirm that your unit has a removable Epson interface board. Have your installer follow the **UB-BOARD Replacing Procedure** for your unit and check its required switch settings. [Epson manuals for the TM-T88IV and UB-E04](https://support.epson.net/publist/bsmanual.php?lang=EN&model=TM-T88IV)
2. Remove the retaining screws and slide the old interface board straight out. Holding the UB-E04 by its edges, slide it along the guides until seated and secure its screws. Leave the drawer connected to DK when reconnecting the cables. Connect the new Ethernet socket to the shop's private network switch, reconnect power and turn the printer on.
3. Ask your network administrator to read the card's network status sheet and reserve a stable address for it. Give the bridge PC access to the printer on TCP port 9100 on the private network.
4. Change the printer ID in both the branch settings and the enrolled bridge's allowed list. For example, a printer assigned 192.0.2.25 would use `tcp://192.0.2.25:9100`. Substitute the address on your own status sheet. Restart the bridge with the updated list and select the same branch printer at each counter.
5. Send one training receipt from each counter in turn. Match each printed number to its sale. With a compatible drawer and a drawer-enabled test, confirm that the drawer at the shared printer opens. Scan a test barcode and compare the scanned value to the expected digits.

## Where the receipt number comes from

Keep each counter signed in under its own registered counter identity. Pharmacy assigns numbers from a branch-wide sequence. An offline counter uses its own reserved block, so two counters can issue distinct numbers even while disconnected. Slips from different blocks can reach the printer out of numerical order. Sharing the printer changes where the slip comes out. The sale retains its original counter and receipt number, including when you reprint it.

## Check the software without hardware

From the repository root, run `bun test scripts/accept-epson-tm-t88iv.test.ts`. This sends synthetic ESC/POS bytes through the bridge to a fake printer on the same computer. The owner still needs to check paper, drawer movement and barcode scanning on the actual unit.
