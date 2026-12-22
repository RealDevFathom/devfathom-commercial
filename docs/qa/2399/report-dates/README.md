# Pharmacy report dates across a branch close

At 04:30 in Karachi on December 1, the branch that closes at midnight has started December. The branch closing at 05:00 is still on November 30. Under **This month**, the first branch compares November 30 and the second compares October 2–31.

The left column shows current dates. The focused amount on the right belongs to the previous period. Its accessible name previously identified November 1, which neither branch was comparing. The corrected button identifies November 30 and shows the full PKR 200.00 included in the previous total.

| Width  | Theme | Before                            | After                              |
| ------ | ----- | --------------------------------- | ---------------------------------- |
| 375px  | Light | [PKR 0.00](before-375-light.jpg)  | [PKR 200.00](after-375-light.jpg)  |
| 375px  | Dark  | [PKR 0.00](before-375-dark.jpg)   | [PKR 200.00](after-375-dark.jpg)   |
| 768px  | Light | [PKR 0.00](before-768-light.jpg)  | [PKR 200.00](after-768-light.jpg)  |
| 768px  | Dark  | [PKR 0.00](before-768-dark.jpg)   | [PKR 200.00](after-768-dark.jpg)   |
| 1024px | Light | [PKR 0.00](before-1024-light.jpg) | [PKR 200.00](after-1024-light.jpg) |
| 1024px | Dark  | [PKR 0.00](before-1024-dark.jpg)  | [PKR 200.00](after-1024-dark.jpg)  |
| 1440px | Light | [PKR 0.00](before-1440-light.jpg) | [PKR 200.00](after-1440-light.jpg) |
| 1440px | Dark  | [PKR 0.00](before-1440-dark.jpg)  | [PKR 200.00](after-1440-dark.jpg)  |

Pressing Enter on the corrected amount opened 50 sales worth PKR 195.00. **Next records** opened the [remaining PKR 5.00 sale](second-page.jpg). Both pages requested November 30 using the comparison's original reporting time. Escape returned focus to the selected amount.

An offline Chromium test mounted the report and shared chart components with identical synthetic responses before and after. All 16 combinations of width, theme and motion preference passed after the fix. The images above use reduced motion. The test checked keyboard focus, pagination, console output and document width. It did not use a signed-in session or live data.

Separate PostgreSQL tests verify branch-specific dates and sale amounts. They also check that a selection made at 05:00 still returns the two sale lines shown immediately before the cutoff. The reporting time controls which business dates are selected. Current permissions and data can still change.
