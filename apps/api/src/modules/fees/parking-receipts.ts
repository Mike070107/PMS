// 仅使用一通收费原单与停车申请的明确关联。普通泊位账单可能没有续期任务。
export const parkingReceiptSql = `SELECT posting_id AS "txnId",plate,state,command#>>'{renewal,endDate}' AS "endDate",
  CASE WHEN state IN ('synced','payment_review') THEN updated_at END AS "receivedAt",
  CASE WHEN state='payment_review' THEN last_error END AS error
  FROM mis_parking_requests WHERE tenant_id=$1 AND posting_id=ANY($2::int[])
  ORDER BY updated_at DESC,id DESC`;
