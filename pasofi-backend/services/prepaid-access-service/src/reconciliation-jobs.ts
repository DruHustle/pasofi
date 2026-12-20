import type {Pool,PoolClient} from 'pg';

// Wakes the reconciliation worker for one attempt. The worker's fresh provider
// retrieval, never the caller, decides the outcome. An active lease keeps its
// due time; a later request still forces another check after it finishes.
export async function requestPaymentReconciliation(db:Pool|Pick<PoolClient,'query'>,attemptId:string):Promise<void>{
 await db.query(`INSERT INTO payment_reconciliation_jobs(attempt_id) VALUES($1)
  ON CONFLICT(attempt_id) DO UPDATE SET requested_version=payment_reconciliation_jobs.requested_version+1,
   state=CASE WHEN payment_reconciliation_jobs.state='leased' THEN 'leased' ELSE 'pending' END,
   attempt_count=CASE WHEN payment_reconciliation_jobs.state IN ('idle','dead') THEN 0 ELSE payment_reconciliation_jobs.attempt_count END,
   due_at=CASE WHEN payment_reconciliation_jobs.state='leased' THEN payment_reconciliation_jobs.due_at ELSE now() END,updated_at=now()`,[attemptId]);
}
