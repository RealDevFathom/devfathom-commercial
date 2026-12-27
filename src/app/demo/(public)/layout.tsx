'use client';

import { useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, ArrowUpRight, Moon, RotateCcw, Sun } from 'lucide-react';
import { Logo } from '@/components/brand/logo';
import { PageTransition } from '@/components/motion/page-transition';
import { useTheme } from '@/components/theme-provider';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { demoVerticalForPath } from '@/lib/demo/public-demos';

export default function PublicDemoLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const vertical = demoVerticalForPath(pathname);
  const [run, setRun] = useState(0);
  const { theme, setTheme } = useTheme();

  return (
    <div className="studio-viewport has-[[data-expanded=true]]:p-0 has-[[data-expanded=true]]:[&>div]:rounded-none has-[[data-expanded=true]]:[&>div>header]:hidden h-dvh overflow-hidden text-text-strong">
      <a
        href="#demo-main"
        className="sr-only top-3 left-3 z-50 rounded-control bg-primary px-4 py-2 text-sm text-primary-foreground focus:not-sr-only focus:fixed"
      >
        Skip to demo
      </a>
      <div className="studio-shell flex h-full min-w-0 flex-col overflow-hidden">
        <header className="studio-topbar flex min-h-16 flex-wrap items-center gap-1 border-b border-border-subtle px-4 sm:gap-3 sm:px-6 xl:px-8">
          <Logo textClassName={vertical ? 'hidden sm:inline' : ''} />
          {vertical && (
            <Link href="/demo" className={buttonVariants({ variant: 'ghost', size: 'touch' })}>
              <ArrowLeft aria-hidden />
              All demos
            </Link>
          )}
          <div className="ml-auto flex items-center gap-1 sm:gap-3">
            {vertical && (
              <Dialog>
                <DialogTrigger
                  render={<Button variant="ghost" size="touch" aria-label="Restart demo" />}
                >
                  <RotateCcw aria-hidden />
                  <span className="hidden sm:inline">Restart</span>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Restart this demo?</DialogTitle>
                    <DialogDescription>
                      Your choices will be cleared and the sample data will return to the first
                      step.
                    </DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <DialogClose render={<Button variant="outline" size="touch" />}>
                      Cancel
                    </DialogClose>
                    <DialogClose
                      render={<Button variant="destructive" size="touch" />}
                      onClick={() => setRun(run + 1)}
                    >
                      Restart demo
                    </DialogClose>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            )}
            <button
              type="button"
              className="studio-icon-button"
              aria-label={theme === 'light' ? 'Use dark theme' : 'Use light theme'}
              onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
            >
              {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
            </button>
            <a
              href={vertical ? `/login?vertical=${vertical}` : '/login'}
              className={buttonVariants({ variant: 'ghost', size: 'touch' })}
            >
              Sign in <ArrowUpRight className="hidden sm:block" aria-hidden />
            </a>
          </div>
        </header>
        <main
          key={pathname + run}
          id="demo-main"
          tabIndex={-1}
          className="studio-canvas min-h-0 flex-1 overflow-y-auto"
        >
          <PageTransition
            className={
              vertical
                ? 'studio-stage h-full'
                : 'studio-stage mx-auto w-full max-w-[1240px] px-4 py-6 sm:px-8 sm:py-8 xl:py-10'
            }
          >
            {children}
          </PageTransition>
        </main>
      </div>
    </div>
  );
}
