export type ClaimedEvent = {
  id: string;
  eventId: string;
  type: string;
  payload: unknown;
  attemptNumber: number;
  maxAttempts: number;
  workerId: string;
};
