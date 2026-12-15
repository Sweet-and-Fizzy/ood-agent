// Turns run progress into AG-UI events. It keeps track of what is open, so
// every text message, tool call and step is closed before the run ends,
// however it ends.
import { EventType, type BaseEvent, type Interrupt, type Message } from '@ag-ui/core';
import type { ChartPayload } from '@connectci/xdmod-charts';
import type { AnswerModel, ConnectNeed } from '../../shared/conversation.js';
import { randomId } from '../store/files.js';

export type Send = (event: BaseEvent) => void;

export class Emitter {
  private textId: string | undefined;
  private readonly openSteps = new Set<string>();
  private ended = false;

  constructor(
    private readonly send: Send,
    readonly threadId: string,
    readonly runId: string,
  ) {}

  private emit(event: Record<string, unknown> & { type: EventType }): void {
    if (this.ended) return;
    this.send({ ...event, timestamp: Date.now() } as BaseEvent);
  }

  started(): void {
    this.emit({ type: EventType.RUN_STARTED, threadId: this.threadId, runId: this.runId });
  }

  snapshot(messages: Message[]): void {
    this.emit({ type: EventType.MESSAGES_SNAPSHOT, messages });
  }

  /** Adds visible assistant text, opening a message for it if none is open. Returns the message id. */
  text(piece: string, messageId?: string): string {
    if (this.textId === undefined) {
      this.textId = messageId ?? randomId();
      this.emit({ type: EventType.TEXT_MESSAGE_START, messageId: this.textId, role: 'assistant' });
    }
    if (piece !== '') this.emit({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: this.textId, delta: piece });
    return this.textId;
  }

  /** Closes the open text message and returns its id, if there was one. */
  endText(): string | undefined {
    const id = this.textId;
    if (id !== undefined) this.emit({ type: EventType.TEXT_MESSAGE_END, messageId: id });
    this.textId = undefined;
    return id;
  }

  /** A whole tool call: start, its arguments, end. */
  toolCall(id: string, name: string, args: string, parentMessageId: string): void {
    this.endText();
    this.emit({ type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: name, parentMessageId });
    if (args !== '') this.emit({ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: args });
    this.emit({ type: EventType.TOOL_CALL_END, toolCallId: id });
  }

  toolResult(toolCallId: string, messageId: string, content: string): void {
    this.endText();
    this.emit({ type: EventType.TOOL_CALL_RESULT, toolCallId, messageId, content, role: 'tool' });
  }

  /** The model that wrote an answer after a move, for the page alone; a reload gets it from the saved answer. */
  answerModel(messageId: string, model: AnswerModel): void {
    this.emit({ type: EventType.CUSTOM, name: 'answer_model', value: { messageId, model } });
  }

  /** The servers a question needs the user to connect, for its Connect buttons; a reload gets them from the saved question. */
  connectNeeded(questionId: string, needed: ConnectNeed[]): void {
    this.emit({ type: EventType.CUSTOM, name: 'connect_needed', value: { questionId, needed } });
  }

  /** A tool call's chart, for the page alone; keyed by the call's id. */
  chart(toolCallId: string, chart: ChartPayload, instance: NonNullable<ChartPayload['instance']>): void {
    this.emit({ type: EventType.ACTIVITY_SNAPSHOT, messageId: toolCallId, activityType: 'xdmod-chart', content: { chart, instance } });
  }

  /** Starts a progress step; its name is unique, and the words to show go in metadata. */
  stepStarted(name: string, label: string): void {
    this.endText();
    this.openSteps.add(name);
    this.emit({ type: EventType.STEP_STARTED, stepName: name, metadata: { label } });
  }

  stepFinished(name: string): void {
    if (!this.openSteps.delete(name)) return;
    this.emit({ type: EventType.STEP_FINISHED, stepName: name });
  }

  private closeAll(): void {
    this.endText();
    for (const name of [...this.openSteps]) this.stepFinished(name);
  }

  finished(outcome: { type: 'success' } | { type: 'cancelled' } | { type: 'interrupt'; interrupts: Interrupt[] }, result?: unknown): void {
    this.closeAll();
    this.emit({ type: EventType.RUN_FINISHED, threadId: this.threadId, runId: this.runId, outcome, ...(result === undefined ? {} : { result }) });
    this.ended = true;
  }

  error(message: string, code?: string): void {
    this.closeAll();
    this.emit({ type: EventType.RUN_ERROR, message, ...(code ? { code } : {}) });
    this.ended = true;
  }

  get done(): boolean {
    return this.ended;
  }
}
