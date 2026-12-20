import { llm } from '@livekit/agents';
import { z } from 'zod';

import { canPromiseOwnerRecap } from '../src/owner-channel.js';
import {
  asObject,
  makeToolOutcomeEvents,
  notKnownLogLine,
  notKnownText,
  webOutcome,
  type NotKnownKind,
  type ToolEventSink,
} from '../src/tool-outcome.js';
import { logToolCall } from '../src/tool-log.js';
import { DEFAULT_TIME_ZONE } from '../src/per-call-context.js';
import { makeUnconfirmedWrites, type UnconfirmedWrites } from '../src/unconfirmed-writes.js';

/**
 * Tool `record_order` — enregistre une commande/réservation dictée par le
 * client au téléphone dans le Google Sheet "Commandes" du tenant (via
 * /api/orders/record côté web). Enregistré UNIQUEMENT quand `ordersEnabled`
 * est vrai dans /api/agent/config (toggle "Commandes" de la tuile CRM).
 *
 * Routing tenant identique aux tools calendrier : x-tenant-phone (SIP) sinon
 * x-tenant-user-id (web LiveTest). x-internal-secret + Content-Type posés par
 * webPost.
 */
export interface OrdersToolContext {
  dialedPhone: string;
  getDialedPhone?: () => string;
  tenantUserId: string;
  getCallerPhone?: () => string;
  /** The served hasOwnerChannel (only a literal true counts: src/owner-channel.ts). */
  hasOwnerChannel?: unknown;
  /** The served canDeliverOwnerRecap (see tools/calendar.ts ToolContext). */
  canDeliverOwnerRecap?: unknown;
  /** THIS call's log of NOT_KNOWN writes, shared with the calendar tools. Absent → a private one. */
  unconfirmedWrites?: UnconfirmedWrites;
  /** Live getter of the call's language (agent.ts callerLanguage). Absent → `language`. */
  getLanguage?: () => string;
  /** The account's primary language (fallback of getLanguage). */
  language?: unknown;
  /** Where the `tool_outcome` events go: agent.ts passes remoteLog (tests a
   *  stub). Absent → no event (a suite that counts web requests is unchanged). */
  sendEvent?: ToolEventSink;
}

export const makeOrdersTools = (ctx: OrdersToolContext) => {
  /** The `tool_outcome` events of THIS call (first DONE per family × access is per call). */
  const outcomeEvents = makeToolOutcomeEvents(ctx.sendEvent ?? (() => undefined));
  /** The NOT_KNOWN writes of THIS call (an order has no date / time / event). */
  const unconfirmed = ctx.unconfirmedWrites ?? makeUnconfirmedWrites(DEFAULT_TIME_ZONE);
  const recordOrder = llm.tool({
    description:
      "Enregistre une commande ou une réservation que le client passe au téléphone (produit/service, quantité, détails). À appeler dès que le client confirme ce qu'il veut commander/réserver. Le numéro de l'appelant est rempli automatiquement ; le nom et les autres champs sont optionnels — n'invente rien, ne renseigne que ce que le client a réellement dit. Suis ta persona pour savoir quelles infos demander (ex. le nom).",
    parameters: z.object({
      item: z.string().describe('Produit ou service commandé/réservé.'),
      quantity: z
        .number()
        .int()
        .nullish()
        .describe('Quantité (optionnel).'),
      description: z
        .string()
        .nullish()
        .describe('Détails ou précisions utiles (optionnel).'),
      name: z.string().nullish().describe('Nom du client (optionnel).'),
      center: z
        .string()
        .nullish()
        .describe('Lieu / point de retrait si pertinent (optionnel).'),
    }),
    execute: async ({ item, quantity, description, name, center }) => {
      logToolCall('record_order', { item, quantity, description, name, center });
      const dialedPhone = ctx.getDialedPhone?.() || ctx.dialedPhone;
      const headers: Record<string, string> = {};
      if (dialedPhone) {
        headers['x-tenant-phone'] = dialedPhone;
      } else if (ctx.tenantUserId) {
        headers['x-tenant-user-id'] = ctx.tenantUserId;
      }
      const phone = ctx.getCallerPhone?.() || '';
      const notKnown = (why: NotKnownKind, status?: number): string => {
        // One entry per distinct order in this call: the same order again
        // adds nothing. The key stays in memory, it is never sent.
        unconfirmed.record('order', JSON.stringify([item, quantity ?? null, description ?? null, name ?? null, center ?? null]));
        console.log(notKnownLogLine('record_order', why, status));
        outcomeEvents.notKnown('record_order', why);
        return notKnownText('record_order', {
          language: ctx.getLanguage ? ctx.getLanguage() : ctx.language,
          hasOwnerChannel: canPromiseOwnerRecap(ctx.canDeliverOwnerRecap, ctx.hasOwnerChannel),
        });
      };
      // The orders route has no refusal the caller can act on: any non-2xx is
      // NOT_KNOWN (logged with its status, never the body: it may echo the order).
      const out = await webOutcome(
        '/api/orders/record',
        {
          item,
          quantity: quantity ?? undefined,
          description: description ?? undefined,
          name: name ?? undefined,
          phone,
          center: center ?? undefined,
        },
        { headers, timeoutMs: 10_000 },
      );
      if (out.kind !== 'answer') return notKnown(out.kind === 'not_known' ? out.why : '4xx', out.status);
      // DONE only on the route's explicit `success: true`.
      if (asObject(out.body)?.['success'] !== true) return notKnown('malformed', out.status);
      outcomeEvents.done('record_order');
      return 'Commande enregistrée.';
    },
  });

  return { record_order: recordOrder };
};
