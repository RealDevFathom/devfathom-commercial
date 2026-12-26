'use client';

import { useActionState, useState } from 'react';
import Link from 'next/link';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { LearningItem } from '@/lib/university/learning';
import { saveMaterial } from './actions';

function ErrorMessage({ message }: { message: string }) {
  return message ? (
    <p role="alert" className="text-sm text-destructive">
      {message}
    </p>
  ) : null;
}

export function Editor({
  sectionId,
  item,
  kind,
  clientRequestKey,
  deadline,
  cancel,
}: {
  sectionId: string;
  item?: LearningItem;
  kind: LearningItem['kind'];
  clientRequestKey: string;
  deadline: string;
  cancel: string;
}) {
  const [error, action, pending] = useActionState(
    saveMaterial.bind(
      null,
      item
        ? { action: 'edit', sectionId, itemId: item.id, revision: item.revision }
        : { action: 'draft', sectionId, kind, clientRequestKey }
    ),
    ''
  );
  const [title, setTitle] = useState(item?.title ?? '');
  const [body, setBody] = useState(item?.body ?? '');
  const [due, setDue] = useState(deadline);
  return (
    <form action={action} className="grid min-w-0 gap-4 text-sm">
      <label className="grid min-w-0 gap-1">
        Title
        <Input
          className="min-h-11"
          name="title"
          required
          maxLength={160}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          disabled={pending}
        />
      </label>
      {kind === 'ASSIGNMENT' && (
        <label className="grid min-w-0 gap-1">
          Due date and time (Pakistan time)
          <Input
            type="datetime-local"
            required
            className="min-h-11 w-full min-w-0"
            name="dueAt"
            value={due}
            onChange={(e) => setDue(e.target.value)}
            disabled={pending}
          />
        </label>
      )}
      <label className="grid min-w-0 gap-1">
        {kind === 'LESSON' ? 'Lesson text' : 'Assignment instructions'}
        <Textarea
          className="min-h-48"
          name="body"
          required
          maxLength={12000}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          disabled={pending}
        />
      </label>
      <p className="text-text-muted">Save a draft to preview what students will see.</p>
      <ErrorMessage message={error} />
      <div className="flex flex-wrap gap-2">
        <Button size="touch" type="submit" disabled={pending || !title.trim() || !body.trim()}>
          {pending ? 'Saving…' : 'Save draft'}
        </Button>
        <Link className={buttonVariants({ size: 'touch', variant: 'ghost' })} href={cancel}>
          Cancel
        </Link>
      </div>
    </form>
  );
}

export function Publish({
  sectionId,
  itemId,
  revision,
  assignment,
  edit,
}: {
  sectionId: string;
  itemId: string;
  revision: number;
  assignment: boolean;
  edit: string;
}) {
  const [error, action, pending] = useActionState(
    saveMaterial.bind(null, { action: 'publish', sectionId, itemId, revision }),
    ''
  );
  return (
    <form action={action} className="grid gap-3 border-t border-border-subtle pt-4 text-sm">
      {assignment && <input type="hidden" name="reviews" value="1" />}
      <p className="text-text-muted">
        Publishing shares this {assignment ? 'assignment' : 'lesson'} with enrolled students. You
        cannot edit it afterward.
      </p>
      <ErrorMessage message={error} />
      <div className="flex flex-wrap gap-2">
        <Button size="touch" type="submit" disabled={pending}>
          {pending ? 'Publishing…' : assignment ? 'Publish assignment' : 'Publish lesson'}
        </Button>
        <Link className={buttonVariants({ size: 'touch', variant: 'outline' })} href={edit}>
          Edit draft
        </Link>
      </div>
    </form>
  );
}

export function Feedback({
  sectionId,
  submissionId,
  revision,
}: {
  sectionId: string;
  submissionId: string;
  revision: number;
}) {
  // Refreshing another review can bring in a newer answer. Keep the draft bound
  // to the answer the instructor actually read until they confirm the revision.
  const [draft, setDraft] = useState<{ text: string; revision: number } | null>(null);
  const draftRevision = draft?.revision ?? revision;
  const changed = draftRevision !== revision;
  const [error, action, pending] = useActionState(
    saveMaterial.bind(null, {
      action: 'feedback',
      sectionId,
      submissionId,
      revision: draftRevision,
    }),
    ''
  );
  return (
    <form action={action} className="grid min-w-0 gap-3 text-sm">
      <label className="grid min-w-0 gap-1">
        Feedback
        <Textarea
          name="feedback"
          maxLength={4000}
          required
          value={draft?.text ?? ''}
          onChange={(e) =>
            setDraft(e.target.value ? { text: e.target.value, revision: draftRevision } : null)
          }
          disabled={pending}
        />
      </label>
      <p className="text-text-muted">
        Sending feedback locks this submission and your comments. Record scores separately in
        Assessments.
      </p>
      {changed ? (
        <>
          <p role="alert" className="text-warning">
            The student revised this answer. Review the new answer above before sending your draft.
          </p>
          <Button
            type="button"
            size="touch"
            variant="outline"
            className="justify-self-start"
            disabled={pending}
            onClick={() => setDraft((current) => current && { ...current, revision })}
          >
            I reviewed the update
          </Button>
        </>
      ) : (
        <ErrorMessage message={error} />
      )}
      <Button
        type="submit"
        className="justify-self-start"
        variant="outline"
        size="touch"
        disabled={pending || changed || !draft?.text.trim()}
      >
        {pending ? 'Sending…' : 'Send feedback'}
      </Button>
    </form>
  );
}
