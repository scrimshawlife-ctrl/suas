import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import { hasApiCode } from '../../api/errors';
import { useIdempotencyKey, type IdempotencyKey } from '../../api/idempotency';
import { queryKeys, resourceKeys } from '../../api/keys';
import { cursorPages, useSignedInInfiniteQuery, useSignedInQuery } from '../../api/queries';
import { refreshAfterWrite } from '../../api/refresh-after-write';
import { requireData } from '../../api/require-data';
import type { Schemas } from '../../api/types';
import { NOTIFICATION_REFRESH_MS } from '../../app/poll-intervals';
import type { HelperPreferences, HelperPreferencesBody } from './helper-preferences';

export type CatalogResource = Schemas['CatalogResource'];
export type CheckInWithQuestions = Schemas['CheckInWithQuestions'];
export type CheckInDetail = Schemas['CheckInDetail'];
export type CheckInCompleted = Schemas['CheckInCompleted'];
export type ConsentGrant = Schemas['ConsentGrant'];
export type TrustedContact = Schemas['TrustedContact'];
export type NotificationItem = Schemas['Notification'];
export type GrantConsentBody = Schemas['GrantConsentRequest'];
export type TrustedContactInvitation = Schemas['TrustedContactInvitation'];

/** Keys for resources the shared factory list does not cover yet. */
export const supportKeys = {
  checkIns: resourceKeys('check-ins'),
  consents: resourceKeys('consents'),
  trustedContacts: resourceKeys('trusted-contacts'),
  invitations: resourceKeys('trusted-contact-invitations'),
  publishedTemplates: resourceKeys('published-consent-templates'),
  /** The caller's own helper preferences: one record, no list. */
  helperPreferences: ['helper-preferences'] as const,
};

const PAGE_SIZE = 10;

/** GET /resources, cursor paged: `fetchNextPage` is "Show more listings". */
export function useResources(category: Schemas['ServiceCategory'] | null, county: string | null) {
  return useSignedInInfiniteQuery({
    ...cursorPages({
      queryKey: queryKeys.resources.list({ category, county, limit: PAGE_SIZE }),
      fetchPage: async (page) => {
        const { data } = await api.GET('/api/v0/resources', {
          params: {
            query: {
              ...(category ? { category } : {}),
              ...(county ? { county } : {}),
              limit: PAGE_SIZE,
              ...page,
            },
          },
        });
        return requireData(data, 'listings');
      },
    }),
    enabled: category !== null && county !== null,
  });
}

const RESUMABLE_FILTER = { status: 'IN_PROGRESS' } as const;

/** GET /check-ins?status=IN_PROGRESS: the caller's unfinished Check-In (24 h), or null. */
export function useResumableCheckIn(enabled = true) {
  return useSignedInQuery({
    queryKey: supportKeys.checkIns.list(RESUMABLE_FILTER),
    enabled,
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/check-ins', {
        params: { query: RESUMABLE_FILTER },
      });
      return requireData(data, 'Check-Ins').check_ins[0] ?? null;
    },
  });
}

/** GET /check-ins/{id}: the questions and which of them already have an answer. */
export function useCheckIn(checkInId: string | undefined) {
  return useSignedInQuery({
    queryKey: supportKeys.checkIns.detail(checkInId ?? ''),
    enabled: checkInId !== undefined,
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/check-ins/{id}', {
        params: { path: { id: checkInId ?? '' } },
      });
      return requireData(data, 'Check-In');
    },
  });
}

/** POST /check-ins: starts one Check-In and returns its questions. */
export function useStartCheckIn() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { data } = await api.POST('/api/v0/check-ins');
      return requireData(data, 'Check-In');
    },
    onSuccess: () => refreshAfterWrite(queryClient, supportKeys.checkIns.lists()),
  });
}

/**
 * POST /check-ins/{id}/responses: one closed-choice answer, saved on the server at once.
 * The cached detail learns the answered id, so a later resume opens past it.
 */
export function useSaveCheckInAnswer(checkInId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { questionId: string; answerOptionId: string }) => {
      const { data } = await api.POST('/api/v0/check-ins/{id}/responses', {
        params: { path: { id: checkInId ?? '' } },
        body: { question_id: input.questionId, answer_option_id: input.answerOptionId },
      });
      return requireData(data, 'answer');
    },
    onSuccess: (_saved, input) =>
      queryClient.setQueryData<CheckInDetail>(
        supportKeys.checkIns.detail(checkInId ?? ''),
        (detail) =>
          detail && {
            ...detail,
            answered_question_ids: [
              ...new Set([...detail.answered_question_ids, input.questionId]),
            ],
          },
      ),
  });
}

/** POST /check-ins/{id}/commands/complete. Safe to repeat: the server replays. */
export function useCompleteCheckIn(checkInId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { data } = await api.POST('/api/v0/check-ins/{id}/commands/complete', {
        params: { path: { id: checkInId ?? '' } },
      });
      return requireData(data, 'result');
    },
    onSuccess: () => refreshAfterWrite(queryClient, supportKeys.checkIns.lists()),
  });
}

/** GET /consents. */
export function useConsents() {
  return useSignedInQuery({
    queryKey: supportKeys.consents.list(),
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/consents');
      return requireData(data, 'consents').consents;
    },
  });
}

/**
 * GET /consent-templates/published: the template version a new grant must cite. A 404 means
 * none is published, which the caller shows as "not available"; it is not retried.
 */
export function usePublishedConsentTemplate(purpose: string) {
  return useSignedInQuery({
    queryKey: supportKeys.publishedTemplates.detail(purpose),
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/consent-templates/published', {
        params: { query: { purpose } },
      });
      return requireData(data, 'consent template');
    },
  });
}

/**
 * POST /consents/{id}/commands/revoke. Key: one per caller (or the caller's `shared` key), kept
 * across retries and renewed only after a success.
 */
export function useRevokeConsent(shared?: IdempotencyKey) {
  const queryClient = useQueryClient();
  const own = useIdempotencyKey();
  const key = shared ?? own;
  return useMutation({
    mutationFn: async (consentGrantId: string) => {
      const { data } = await api.POST('/api/v0/consents/{id}/commands/revoke', {
        params: { path: { id: consentGrantId } },
        headers: key.headers(),
      });
      return requireData(data, 'consent');
    },
    onSuccess: () => {
      key.renew();
      return refreshAfterWrite(queryClient, supportKeys.consents.all);
    },
  });
}

/**
 * POST /consents. Key: one per caller (or `shared`), renewed after a success or a superseded
 * template (CONSENT_TEMPLATE_UNAVAILABLE), since the retry then cites a new version.
 */
export function useGrantConsent(shared?: IdempotencyKey) {
  const queryClient = useQueryClient();
  const own = useIdempotencyKey();
  const key = shared ?? own;
  return useMutation({
    mutationFn: async (body: GrantConsentBody) => {
      const { data } = await api.POST('/api/v0/consents', { body, headers: key.headers() });
      return requireData(data, 'consent');
    },
    onSuccess: () => {
      key.renew();
      return refreshAfterWrite(queryClient, supportKeys.consents.all);
    },
    onError: (error) => {
      if (hasApiCode(error, 'CONSENT_TEMPLATE_UNAVAILABLE')) key.renew();
    },
  });
}

/** GET /trusted-contacts. */
export function useTrustedContacts() {
  return useSignedInQuery({
    queryKey: supportKeys.trustedContacts.list(),
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/trusted-contacts');
      return requireData(data, 'trusted contacts').trusted_contacts;
    },
  });
}

/** POST /trusted-contacts. Key: one per form, kept across retries and renewed only after a success. */
export function useInviteTrustedContact() {
  const queryClient = useQueryClient();
  const key = useIdempotencyKey();
  return useMutation({
    mutationFn: async (input: { relationshipLabel: string; email: string }) => {
      const { data } = await api.POST('/api/v0/trusted-contacts', {
        body: { relationship_label: input.relationshipLabel, invite_email: input.email },
        headers: key.headers(),
      });
      return requireData(data, 'invitation');
    },
    onSuccess: () => {
      key.renew();
      return refreshAfterWrite(queryClient, supportKeys.trustedContacts.all);
    },
  });
}

/**
 * Remove a trusted contact. An ACTIVE RED-alert grant to them is revoked first, then the contact
 * is removed. Both lists are refreshed even after a partial failure, so a retry sees the grant
 * already revoked. Keys: one per step, kept across retries and both renewed only after a success.
 */
export function useRemoveTrustedContact() {
  const queryClient = useQueryClient();
  const revokeKey = useIdempotencyKey();
  const removeKey = useIdempotencyKey();
  return useMutation({
    mutationFn: async (input: { trustedContactId: string; redGrantId: string | undefined }) => {
      if (input.redGrantId !== undefined) {
        await api.POST('/api/v0/consents/{id}/commands/revoke', {
          params: { path: { id: input.redGrantId } },
          headers: revokeKey.headers(),
        });
      }
      const { data } = await api.POST('/api/v0/trusted-contacts/{id}/commands/remove', {
        params: { path: { id: input.trustedContactId } },
        headers: removeKey.headers(),
      });
      return requireData(data, 'trusted contact');
    },
    onSuccess: () => {
      revokeKey.renew();
      removeKey.renew();
    },
    onSettled: () =>
      refreshAfterWrite(queryClient, supportKeys.consents.all, supportKeys.trustedContacts.all),
  });
}

/** GET /trusted-contacts/invitations: invites waiting for the signed-in person. */
export function useInvitations() {
  return useSignedInQuery({
    queryKey: supportKeys.invitations.list(),
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/trusted-contacts/invitations');
      return requireData(data, 'invitations').invitations;
    },
  });
}

/**
 * POST /trusted-contacts/{id}/commands/accept, as the invitee. Key: one per invitation row, kept
 * across retries and renewed only after a success.
 */
export function useAcceptInvitation() {
  const queryClient = useQueryClient();
  const key = useIdempotencyKey();
  return useMutation({
    mutationFn: async (trustedContactId: string) => {
      const { data } = await api.POST('/api/v0/trusted-contacts/{id}/commands/accept', {
        params: { path: { id: trustedContactId } },
        headers: key.headers(),
      });
      return requireData(data, 'invitation');
    },
    onSuccess: () => key.renew(),
    onSettled: () => refreshAfterWrite(queryClient, supportKeys.invitations.all),
  });
}

/** The inbox's page size from before the server's default dropped to 20 (API.md §5). */
const NOTIFICATION_LIMIT = 50;

/**
 * GET /notifications, NOTIFICATION_LIMIT at a time, paged by `next_cursor`. A poll re-reads
 * every loaded page from the first, so pages opened by "Show more" stay open and a new notice
 * pushes the rest down without gaps or repeats.
 */
export function useNotifications() {
  return useSignedInInfiniteQuery({
    ...cursorPages({
      queryKey: queryKeys.notifications.list(),
      fetchPage: async (page) => {
        const { data } = await api.GET('/api/v0/notifications', {
          params: { query: { limit: NOTIFICATION_LIMIT, ...page } },
        });
        return requireData(data, 'notifications');
      },
    }),
    refetchInterval: NOTIFICATION_REFRESH_MS,
  });
}

/** GET /me/helper-preferences: the caller's own choices; empty lists when none are saved. */
export function useHelperPreferences() {
  return useSignedInQuery({
    queryKey: supportKeys.helperPreferences,
    queryFn: async () => {
      const { data } = await api.GET('/api/v0/me/helper-preferences');
      return requireData(data, 'helper preferences');
    },
  });
}

/**
 * PUT /me/helper-preferences replaces the whole set; two empty lists delete it. The open list
 * is ordered and marked by these choices, so it is read again.
 */
export function useSaveHelperPreferences() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: HelperPreferencesBody) => {
      const { data } = await api.PUT('/api/v0/me/helper-preferences', { body });
      return requireData(data, 'helper preferences');
    },
    onSuccess: (saved: HelperPreferences) => {
      queryClient.setQueryData(supportKeys.helperPreferences, saved);
      return refreshAfterWrite(queryClient, queryKeys.serviceRequests.list({ ownership: 'open' }));
    },
  });
}
