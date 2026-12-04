# P37 order retry visual QA

Route: `/pharmacy/orders` on a disposable local workspace with synthetic seed data.

The screenshots show the existing conflict notice after retrying an edited basket at 375, 768,
1024 and 1440 pixels in both themes. The browser returned a synthetic conflict for the placement
request and verified that a pure retry sent the original key and an edited retry sent a new key.
No order was submitted by the screenshot test.

The viewport/theme checks also ran with reduced motion. The pass exercised the empty and disabled
basket, keyboard focus and Escape in the customer picker, placement with the keyboard, and document
width. The development toolbar is hidden in the captures.
