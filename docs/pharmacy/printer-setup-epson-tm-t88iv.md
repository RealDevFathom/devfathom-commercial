# Set up an Epson TM-T88IV at the pharmacy counter

This setup assumes an 80 mm roll and a printer that accepts raw ESC/POS data. Compatibility with the TM-T88IV, its interface card and the Windows driver still needs an owner-approved test on the actual equipment. Check the [hardware acceptance matrix](hardware-acceptance-matrix.md) before testing. Use a training branch and sample data.

## Start with one Windows counter and USB

1. Switch the printer off. For a compatible cash drawer, confirm the connector and electrical requirements with the installer. The socket marked **DK** is for the drawer. Keep phone and network cables out of it.
2. Load an 80 mm thermal roll so the paper feeds from underneath. Pull a short length over the front edge and close the lid.
3. Install the Epson Windows driver for the TM-T88IV. Choose USB and connect the printer when the installer asks. In Windows **Printers & scanners**, open its properties, note the local queue name and print a Windows test page. Confirm with your installer that this queue accepts raw ESC/POS data.
4. In **Pharmacy → Printer settings**, select the branch. Have a workspace administrator choose **Thermal receipt printer · 80 mm** and **Save printer settings**. Choose **Print test page** to open the browser print dialog. Select the matching queue and paper size. Check that the ruler fits on one line. This sample uses the browser and has no sale or receipt number.
5. Have the administrator enter a bridge name and printer address for the branch. For a Windows queue named `Front Till`, use `queue:///Front%20Till`. Use the same address in the bridge host’s allowed printer list. Select **Enrol print bridge**. The key appears only once. Give it to the installer securely. On Windows, the installer must inject the credential through `PRINT_BRIDGE_TOKEN`. Token files require POSIX permissions. Follow the [bridge setup instructions](../product/modules/printing.md#enrollment-and-host-setup) on the PC that owns the queue.
6. Keep the bridge running. Open a settled training sale, choose **Thermal · 80 mm** and English, then select **Send to thermal printer**. Match the receipt number to the paper. **Sent to printer** confirms delivery of bytes. Check for the slip before retrying an uncertain job. Use browser printing for Urdu or when the bridge is unavailable.

## Share the printer using a UB-E04 Ethernet card

1. Finish pending jobs and power down the printer. Ask an installer to check compatibility with the specific unit, fit the card and verify switch settings using the [Epson manuals](https://support.epson.net/publist/bsmanual.php?lang=EN&model=TM-T88IV).
2. Connect the Ethernet port to the shop’s private network. Have the network administrator reserve a stable address from the card’s network status sheet and allow the bridge host to reach it on TCP port 9100. Keep this port off the public internet.
3. Enrol a bridge with the new address. For a printer assigned 192.0.2.25, the address would be `tcp://192.0.2.25:9100`. Substitute the address from your own status sheet. Update the bridge host’s allowed printer list and credential. Retire the old bridge after checking its jobs. Each counter should use the same branch printer.
4. Send one training receipt from each counter in turn. Match each printed number to its sale. If your setup also uses a cash drawer or barcode scanner, have the installer test those separately using an approved drawer test and a known sample barcode. A receipt alone does not establish either result.

## Where the receipt number comes from

Keep each counter signed in under its own registered counter identity. Pharmacy assigns numbers from a branch-wide sequence. An offline counter uses a reserved block, so two counters can issue distinct numbers while disconnected. Slips from different blocks can reach the printer out of numerical order. The sale retains its original counter and receipt number when you reprint it.

## Check the software without hardware

From the repository root, run `node node_modules/vitest/vitest.mjs run tests/print-bridge.test.ts -t "isolated fake TCP printer"`. The test sends synthetic receipt, drawer and barcode data to a temporary listener on the same computer. It checks the exact bytes received. It does not connect to a physical device or certify paper output, drawer movement or barcode scanning.
