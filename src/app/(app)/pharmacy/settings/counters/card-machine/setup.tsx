'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import {
  browserSerial,
  connectTestMachine,
  type LocalTerminalConnection,
} from '@/lib/pharmacy/card-terminal/local/connection';
import { FakeMachine } from '@/lib/pharmacy/card-terminal/local/fake-machine';
import { newTestReference } from '@/lib/pharmacy/card-terminal/local/protocol';

const subscribe = () => () => {};
const hasSerial = () => !!browserSerial();
const serverHasSerial = () => false;

export function CardMachineSetup() {
  const wired = useSyncExternalStore(subscribe, hasSerial, serverHasSerial);
  const [fake] = useState(() => new FakeMachine());
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'connected' | 'sending'>('idle');
  const [notice, setNotice] = useState('Choose a machine to start the test.');
  const connection = useRef<LocalTerminalConnection | null>(null);
  const session = useRef<AbortController | null>(null);

  const sending = useRef(false);
  useEffect(
    () => () => {
      const current = session.current;
      session.current = null;
      current?.abort();
    },
    []
  );

  async function connect(useCable: boolean) {
    if (session.current) return;
    const controller = new AbortController();
    session.current = controller;
    setPhase('connecting');
    setNotice(
      useCable
        ? 'Choose the test port and wait for the fake machine to identify itself.'
        : 'Connecting the built-in fake machine…'
    );
    try {
      const port = useCable ? await browserSerial()?.requestPort() : fake.port();
      if (!port) throw new Error('Port unavailable');
      const link = await connectTestMachine(port, controller.signal);
      if (controller.signal.aborted) return;
      connection.current = link;
      link.disconnected.addEventListener(
        'abort',
        () => {
          if (session.current !== controller) return;
          connection.current = null;
          setPhase('idle');
          setNotice(
            sending.current
              ? 'UNKNOWN — the fake machine disconnected before confirming the test amount.'
              : 'Machine disconnected.'
          );
          sending.current = false;
          session.current = null;
        },
        { once: true }
      );
      setPhase('connected');
      setNotice(useCable ? 'Wired fake machine connected.' : 'Built-in fake machine connected.');
    } catch {
      if (session.current !== controller) return;
      session.current = null;
      setPhase('idle');
      setNotice(
        'Could not connect. Choose the port of a fake machine running the test protocol, or use the built-in fake.'
      );
    }
  }

  async function send() {
    const link = connection.current;
    const current = session.current;
    if (!link || !current || sending.current) return;
    sending.current = true;
    setPhase('sending');
    setNotice('Waiting for the fake machine to confirm PKR 1.00…');
    const result = await link.sendTestAmount(newTestReference(), 100);
    if (session.current !== current) return;
    sending.current = false;
    setPhase('connected');
    setNotice(
      result === 'RECEIVED'
        ? 'The fake machine confirmed PKR 1.00.'
        : 'UNKNOWN — the fake machine did not confirm the test amount.'
    );
  }

  return (
    <div className="space-y-4">
      <SectionCard title="Choose a connection">
        <p className="mb-4 max-w-2xl text-sm text-text-muted">
          For a wired test, use Chrome or Edge on a Windows PC over HTTPS. Connect a serial
          simulator by USB or through its serial base, then select its COM port. Keep payment
          terminals unplugged during this test.
        </p>
        <p className="mb-4 max-w-2xl text-sm text-text-muted">
          On iPads and Android tablets, use the built-in fake machine. This setup does not support a
          wired link on those devices.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            size="touch"
            disabled={!wired || phase !== 'idle'}
            onClick={() => void connect(true)}
          >
            Connect card machine
          </Button>
          <Button
            variant="outline"
            size="touch"
            disabled={phase !== 'idle'}
            onClick={() => void connect(false)}
          >
            Use built-in fake machine
          </Button>
        </div>
        {!wired && (
          <p className="mt-3 text-sm text-text-muted">Web Serial is unavailable in this browser.</p>
        )}
      </SectionCard>
      <SectionCard title="Test the connection">
        <p className="mb-4 text-sm text-text-body" role="status">
          {notice}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            size="touch"
            className="h-auto min-h-11 whitespace-normal"
            disabled={phase !== 'connected'}
            onClick={() => void send()}
          >
            Send a test amount to the fake machine
          </Button>
          <Button
            variant="outline"
            size="touch"
            disabled={!['connected', 'sending'].includes(phase)}
            onClick={() => void connection.current?.disconnect()}
          >
            Disconnect
          </Button>
        </div>
      </SectionCard>
    </div>
  );
}
