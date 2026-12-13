# Cameras

## What this screen is for

Use **Cameras** to watch an enabled shop camera live or look at private stills. A still is one picture, not a video. A camera set up for stills can save pictures for counter payments, refunds, closing the day, or when a fridge or other cold storage area goes outside its set temperature range.

In the shop workspace, open **Reports**, then **Cameras**.

## Who can use it

This is an owner screen. Use it only if the shop owner has set you up as a shop administrator. A cashier cannot open it, even from a direct link. If you need a camera checked or a still reviewed, ask the owner. Use your own sign-in.

## Five things you can do here

### 1. Register the shop's camera connection

1. Find **Register a gateway**. The gateway is what connects your shop cameras to this screen. Ask the person who set it up for the address to enter.
2. Pick the **Branch** if asked. Enter a **Gateway name** and the address in **Gateway URL**. Do not enter a camera or recorder password.
3. Set **Evidence retention days**. This is how long the shop keeps stills. The form starts at 7 days and accepts 1 to 90.
4. Select **Register gateway**. Wait for **Gateway registered**. This saves the details. It does not check the equipment.

![The gateway and camera registration forms in a sample pharmacy](img/cameras-setup.png)

### 2. Register a camera and choose what it watches

1. Find **Register a camera**. Pick the **Branch** if asked. Enter a **Camera name** that tells staff which camera it is.
2. Under **Camera gateway**, open **Choose an option** and pick the connection for that branch. You can narrow the list with **Search camera gateway**.
3. Copy the name the installer gave you into **Gateway stream path**. Use the short name, such as `counter-1`, not a full address. Select **Register camera**. The new card starts **Disabled**.
4. Find the card under **Registered cameras**. Give the installer the four IDs on the card. Once they say it is ready, select **Check configured connection**. If it does not pass, leave the camera off.
5. Under **Preset**, choose **No preset** for no event stills, **Counter (tender, refund, daily close)** for counter events, or **Cold chain** for a fridge or other cold storage area. For **Cold chain**, also pick the **Cold-chain zone** from that branch. These choices do not set up stills on their own.
6. After the check passes, tick **Enabled** and select **Save camera settings**. Use the next steps to check that you can actually see a picture.

### 3. Watch a camera live

1. Under **Registered cameras**, find the camera by name and branch. Check that it says **Enabled**.
2. Select **Open live view**. Wait for the picture. If the screen says to start it, select **Play** on the picture. A passed connection check alone does not mean the picture will play.
3. Select **Close live view** when you finish. Opening a different camera closes the first one.

![A sample counter camera showing the synthetic live picture and its controls](img/cameras-live-view.png)

### 4. Look at private stills

1. Under **Registered cameras**, find the right enabled camera and select **Open private evidence**.
2. Look for **Tender** (a payment), **Refund**, **Daily close**, or **Cold-chain excursion** (a storage temperature went outside its set range). The list shows up to 10 of the latest entries. The time beside an entry is shown in UTC, which may differ from the shop clock.
3. Select **Refresh evidence** to check for changes. This does not take a new picture.
4. Select **Close evidence** when done. Do not share the pictures outside the shop's approved process.

![Private evidence for the sample counter, including a synthetic still and a failed entry](img/cameras-evidence.png)

### 5. Change how long a branch keeps stills

1. Go to **Evidence retention by branch** and find the correct branch. Read its **Current policy** before changing it.
2. Enter the number of days the owner agreed to keep stills in **Retention days**. Use a whole number from 1 to 90. A shorter period may hide older pictures right away.
3. Select **Save retention**. Check for **Evidence retention updated** and confirm the new number under **Current policy**.

## What the messages mean

| What you see                                                                                                                                                         | What it means and what to do                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Checking camera access…**                                                                                                                                          | Wait while the screen opens.                                                                                                                                                               |
| **You do not have access to Camera settings. To get it, ask the owner.** / **You do not have access to Pharmacy cameras. To get it, ask a workspace administrator.** | Ask the owner to check your sign-in and whether the shop has Cameras turned on.                                                                                                            |
| **Camera settings could not be loaded.**                                                                                                                             | Select **Try again**. If it still fails, tell the owner.                                                                                                                                   |
| **Camera gateway not configured**                                                                                                                                    | The shop's camera connection is not set up for this screen. Ask the owner to arrange setup. There is no fake feed in its place.                                                            |
| **No active pharmacy branches are available for your access.** / **No active gateways for this branch** / **No gateways registered yet.** / **No active gateway**    | Check the branch. Ask the owner to check whether the branch and its camera connection are active.                                                                                          |
| **No cameras registered yet.**                                                                                                                                       | No cameras are on the list. An owner can register one after the branch's connection is ready.                                                                                              |
| **Gateway registration failed** / **Registration failed** / **Gateway URL must…**                                                                                    | Check the branch, name, and the details from the installer. If the address or short camera name is rejected, ask for the correct one. Never add a password to the address.                 |
| **Disabled. Enable after the configured connection check passes.**                                                                                                   | The camera is off in this app. Follow the setup steps before turning it on.                                                                                                                |
| **Connection not checked.** / **Checking gateway…**                                                                                                                  | Run **Check configured connection**, or wait for it to finish if you already started it.                                                                                                   |
| **No server binding exists yet.**                                                                                                                                    | The installer has not linked this camera to the shop's connection. Give them the four IDs from the camera card.                                                                            |
| **Gateway reader credentials are missing.** / **Gateway reader authentication failed.**                                                                              | The camera connection is missing its sign-in details or they did not work. Ask the installer to check them.                                                                                |
| **Gateway unreachable.**                                                                                                                                             | The app could not reach the shop's camera connection. Ask the installer to check it.                                                                                                       |
| **Stream unavailable or unsupported.** / **The camera relay answered in a way this app does not support.** / **Connection check failed.**                            | Send the installer the message and camera name. Leave a newly added camera off.                                                                                                            |
| **Supported manifest received.**                                                                                                                                     | The connection answered in a form the app can read. Open live view to check the picture.                                                                                                   |
| **Live view closed. Recordings unavailable.** / **Authorizing live view…** / **Loading live video…** / **Live view playing**                                         | Open live view if it is closed. Wait if it is opening. If it says it is playing, check that there is a picture.                                                                            |
| A message about time running out, access ending, or the player not loading                                                                                           | Select **Close live view**, then **Open live view**. If it happens again, run **Check configured connection** and tell the owner.                                                          |
| A message that the browser cannot play the video                                                                                                                     | Try Safari on a Mac, iPhone, or iPad if the message suggests it. If there is still no picture, ask the installer to check what kind of video the camera sends.                             |
| **No active cold-chain zone in this branch.**                                                                                                                        | You cannot save **Cold chain** for this camera yet. Ask the owner to set up a cold storage area in that branch first.                                                                      |
| **Camera settings saved.** / **Evidence retention updated.**                                                                                                         | The change was saved. Check the camera card or branch policy. If saving fails, recheck your choices and ask the owner if it keeps failing.                                                 |
| **Evidence stills: no gateway snapshot service is configured**                                                                                                       | This camera will not take new stills. Older ones may still be there. Ask the installer if the shop needs new stills.                                                                       |
| **Evidence stills: a gateway snapshot service is configured**                                                                                                        | This camera is set up to take stills. Ask the installer to check that it actually takes a picture when it should.                                                                          |
| **Requesting private viewer access…** / **Evidence could not be loaded.** / **Viewer access expired or was revoked.**                                                | Wait if the viewer is opening. For a load error, use **Refresh evidence**. If access ended, select **Close evidence**, then **Open private evidence**. If it still refuses, ask the owner. |
| **No evidence stills recorded for this camera.**                                                                                                                     | There is nothing to show. Check the camera and branch before reporting a missing picture.                                                                                                  |
| **Still pending capture.**                                                                                                                                           | A picture was requested but is not ready. Use **Refresh evidence** after a short wait.                                                                                                     |
| **No still was captured.** / **Captured still is unavailable to view.**                                                                                              | The picture was not saved or cannot be shown. Check the camera and ask the owner if the picture is needed.                                                                                 |
| **Still removed under the camera retention period.**                                                                                                                 | The app cleared the old picture. This screen cannot bring it back.                                                                                                                         |

## What to do when something goes wrong

Write down the branch, camera name, time, and the exact message. For a missing still, also note the kind of event. Give those details to the owner or installer. Do not include passwords, customer details, or pictures in the report.

If a live picture is blank or frozen, close it and open it again once. If it still fails, run **Check configured connection**. If a camera that used to save stills stops doing so, check its **Enabled** and **Preset** settings and read the stills note on its card. Do not change the preset or the number of days the shop keeps pictures just to clear an error.

## What this screen cannot do

- It cannot play or download recordings or show several live pictures at once.
- It cannot find, install, or fix a camera or recorder. Registering one does not test it.
- It cannot take a picture on demand in the shop setup. **Refresh evidence** only reloads the list.
- It cannot create a new still without a camera set up for stills, recover a removed still, or make a private still public.

## Problems found

1. **The heading and camera card disagree about new stills.** Open **Cameras** with a camera that the installer has set up for stills. The line under **Cameras** says new stills are not supported. The same page says on the card that the camera is set up for stills. Ask the installer to check that camera rather than relying on the line at the top.
2. **The screen lets you turn a camera on after a failed check.** Register a camera before the installer has linked it. Select **Check configured connection** and wait for **No server binding exists yet.** Tick **Enabled** and select **Save camera settings**. The screen saves the change and turns on **Open live view** even though the check did not pass. Leave the camera off until the installer has linked it and the check passes.
