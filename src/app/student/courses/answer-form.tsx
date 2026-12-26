'use client';

import { useActionState, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { saveAnswer } from './actions';

export function AnswerForm({
  sectionId,
  itemId,
  revision,
  initial,
  urdu,
}: {
  sectionId: string;
  itemId: string;
  revision: number;
  initial: string;
  urdu: boolean;
}) {
  const id = useId();
  const [body, setBody] = useState(initial);
  const [result, action, pending] = useActionState(
    saveAnswer.bind(null, sectionId, itemId, revision),
    null
  );
  const t = (en: string, ur: string) => (urdu ? ur : en);
  const messages = {
    INVALID: t('Enter an answer of up to 12,000 characters.', '۱۲ ہزار حروف تک جواب درج کریں۔'),
    LIMIT: t(
      'You have reached the submission limit. Contact your instructor.',
      'جواب جمع کرانے کی حد پوری ہو گئی ہے۔ استاد سے رابطہ کریں۔'
    ),
    CLOSED: t('This assignment is closed.', 'اس اسائنمنٹ کے لیے وقت ختم ہو گیا ہے۔'),
    UNAVAILABLE: t(
      'This assignment is unavailable. Check My courses.',
      'یہ اسائنمنٹ دستیاب نہیں۔ میرے کورسز دیکھیں۔'
    ),
    STALE: t(
      'Your submission has changed. Copy your answer before reloading.',
      'جمع شدہ جواب بدل گیا ہے۔ صفحہ دوبارہ کھولنے سے پہلے اپنا جواب نقل کر لیں۔'
    ),
    SESSION: t(
      'Copy your answer and sign in again through the student portal.',
      'اپنا جواب نقل کر کے طلبہ پورٹل میں دوبارہ داخل ہوں۔'
    ),
    FAILED: t(
      'We could not confirm your submission. Please try again.',
      'جواب جمع ہونے کی تصدیق نہیں ہو سکی۔ دوبارہ کوشش کریں۔'
    ),
    SAVED: t('Answer saved.', 'جواب محفوظ ہو گیا۔'),
  };
  return (
    <form action={action} className="grid gap-3 border-t border-border-subtle pt-4">
      <label htmlFor={id} className="font-semibold">
        {t('Your answer', 'آپ کا جواب')}
      </label>
      <Textarea
        id={id}
        name="body"
        required
        maxLength={12000}
        dir="auto"
        className="min-h-32 rounded-control"
        value={body}
        onChange={(event) => setBody(event.target.value)}
        readOnly={pending}
        aria-invalid={result === 'INVALID'}
        aria-describedby={id + '-help ' + id + '-result'}
      />
      <p id={id + '-help'} className="text-sm text-text-muted">
        {t(
          'Plain text, up to 12,000 characters. You can revise your answer until the deadline or instructor review, whichever comes first.',
          'سادہ متن میں ۱۲ ہزار حروف تک لکھیں۔ آخری وقت یا استاد کے جائزے، جو بھی پہلے ہو، تک جواب تبدیل کر سکتے ہیں۔'
        )}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          size="touch"
          disabled={pending || (revision > 0 && body.trim() === initial.trim())}
        >
          {pending
            ? t('Submitting…', 'جمع ہو رہا ہے…')
            : revision
              ? t('Resubmit answer', 'جواب دوبارہ جمع کریں')
              : t('Submit answer', 'جواب جمع کریں')}
        </Button>
        <p
          id={id + '-result'}
          role="status"
          className={result === 'SAVED' ? 'text-success' : 'text-destructive'}
        >
          {result && !pending && messages[result]}
        </p>
      </div>
    </form>
  );
}
