import { invalid } from './stream.js';

/** For transports with durable sessions. CodexProvider uses ephemeral threads instead. */
export interface SessionTransport {
  resume(thread: string, options: { excludeTurns: true }): Promise<string>;
  send(session: string, input: string): Promise<string>;
  page(thread: string, offset: number, limit: number): Promise<string[]>;
}

export class ResumableConversation {
  constructor(private readonly transport: SessionTransport) {}

  async continue(thread: string, input: string) {
    const session = await this.transport.resume(thread, { excludeTurns: true });
    return this.transport.send(session, input);
  }

  async *history(thread: string) {
    const limit = 8;
    let offset = 0;
    for (;;) {
      const page = await this.transport.page(thread, offset, limit);
      if (!Array.isArray(page) || page.length > limit || page.some(turn => typeof turn !== 'string')) invalid();
      if (!page.length) return;
      yield* page;
      offset += page.length;
    }
  }
}
