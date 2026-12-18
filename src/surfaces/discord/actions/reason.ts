const MAX_REASON = 512;

export interface AuditParty {
  id: string;
  username: string;
}

/** X-Audit-Log-Reason for every write an approval makes. */
export function auditReason(approvalId: string, requester: AuditParty, approver: AuditParty): string {
  const reason = `sushii-agent #${approvalId} · requested by ${requester.username} (${requester.id}) · approved by ${approver.username} (${approver.id})`;
  return reason.length <= MAX_REASON ? reason : reason.slice(0, MAX_REASON);
}
