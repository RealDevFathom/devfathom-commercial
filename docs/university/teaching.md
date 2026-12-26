# Operating a teaching term

## Prepare the calendar

In **Academic records**, create the term with its first and last teaching or examination dates, registration dates, drop deadline and maximum credits. The calendar uses Pakistan time. Each deadline includes the selected day. For an existing section without a calendar, create the matching term before accepting new registrations.

Schedule a section against the approved curriculum and its instructor. Add all weekly meetings before registrations or a teaching load are recorded. Enter weekdays from Monday (1) through Sunday (7) and times as minutes after midnight. For example, 9 am to 10 am is 540 to 600. Two meetings may meet at a boundary. The timetable rejects overlapping instructor assignments and double-booked rooms at the same campus, including concurrent terms.

Registration checks the active program, dates, credit limit, timetable, course duplication, holds, leave, prerequisites and examination clashes. A waitlisted place consumes no credits. When a seat opens, the first eligible learner in the queue takes it. A learner who becomes eligible after dropping a different course can also move off its waitlist. When a campus or unit officer clears a hold or publishes a prerequisite, an institution-wide registrar can repeat the registration to recheck the full timetable without losing the queue position. Recorded scores or a submitted grade prevent an ordinary drop.

## Publish lessons and review assignments

Course materials are part of University Academics. They use the existing section, assigned instructor and enrollment records. No external LMS token is needed to teach a class here.

1. As the assigned instructor, open **Teaching workspace** at `/university/academics/sections`, select a section and open **Course materials**. Choose **New lesson** or **New assignment**. For an assignment, enter a future deadline in Pakistan time.
2. Save a draft. Check the title, text and deadline before publishing. You can edit a draft. Publishing makes it visible to active, enrolled students and locks the material. Each section can have up to 100 materials including drafts.
3. As a student, sign in at `/student`, choose **My courses** and select the section. Use the English or Urdu controls to read the material and submit a text answer. Course content stays in the language in which it was written. Students can replace their own answer until the deadline or instructor review, whichever comes first.
4. As the instructor, open the published assignment and read the latest answer. **Send feedback** returns a private comment to the student and locks both the answer and the comment. If the answer has changed, reload and review the latest version before sending. A closed term allows reading only.

Lessons, instructions and answers use plain text up to 12,000 characters. Feedback is limited to 4,000 characters. Record marks separately in **Assessments**. Feedback does not publish a grade. Existing external LMS connections can still receive enrollment events and submit draft grades through [Integration deliveries](pakistan.md#reconcile-external-systems). This workflow does not synchronize lesson text, answers or comments with other providers.

To rehearse with synthetic data, run `tests/e2e/university-learning.spec.ts` against the disposable university pilot with local email capture. The test publishes materials and returns feedback to a sample student.

## Teach and examine

Use **Teaching workspace** at `/university/academics/sections` to find a section. Choose a class meeting that has already started, record attendance and save the page before moving on. A blank entry remains unmarked. A late arrival counts as attended. Excused absences are excluded from the attendance calculation. If another staff member changes a record, reload and check the changes before saving again.

Set up the assessment plan before submitting any grades. Each assessment has a whole-number point maximum and percentage weight. Save points for each assessment, including explicit zeros. A complete weighted result requires all scores and exactly 100% total weight. The gradebook divides each score by its maximum, multiplies by its percentage weight and rounds the sum once to the nearest whole mark. For example, 31 of 40 points at 30% plus 52 of 60 at 70% gives 84.

In **Student support**, schedule exam sittings and record approved adjustments. After the drop deadline and before an exam starts, assign seats by roll number. The room must fit the entire roster. Learners see their own assigned seat and attendance.

## Moderate and close

The instructor submits each completed grade from **Gradebook**. Sections without a weighted plan may use the single-mark submission in **Academic records**. An independent registrar or examinations officer reviews the result. Anyone who submitted the result or entered its component scores cannot publish the initial grade. A reviewer may return the initial draft with a reason. Correct the scores and submit again. The previous submission, scores, reviewer and reason remain in the moderation history.

Learners see results upon publication. Decide appeals from **Academic records**. An amendment creates a separate draft and requires another reviewer to publish it. Issue a new transcript after a correction. Previously issued records retain their original results.

To reproduce GPA, use the recorded cohort scale and pass mark. Assign zero points below the pass mark, otherwise use the highest qualifying threshold. Multiply each attempt's points by its course credits, divide the total by attempted credits and round to two decimals. Term GPA uses attempts in that term. Cumulative GPA uses the highest institutional grade points for each course. Recognized transfer credits satisfy mapped degree requirements and are excluded from GPA.

After the end date, resolve all outstanding grades and appeals before closing the term. Closure cancels remaining waitlist requests. Complete the degree audit, clear outstanding holds, study interruptions, research milestones and applicable library obligations before conferral.
