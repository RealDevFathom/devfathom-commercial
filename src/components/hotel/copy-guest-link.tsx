'use client';
import { useState } from 'react';
import { Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export function CopyGuestLink({ value }: { value: string }) {
  const [notice, setNotice] = useState('');
  return (
    <div className="space-y-2">
      <label className="block text-sm font-medium">
        Private guest link
        <Input
          className="mt-1 min-h-11 rounded-control"
          readOnly
          value={value}
          onFocus={(e) => e.target.select()}
        />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="touch"
          variant="outline"
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setNotice('Link copied.');
            } catch {
              setNotice('Select and copy the link above.');
            }
          }}
        >
          <Copy aria-hidden="true" />
          Copy link
        </Button>
        <span className="text-sm text-text-muted" role="status">
          {notice}
        </span>
      </div>
    </div>
  );
}
