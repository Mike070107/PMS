// 同一申请的回执和重试依据由服务端提供。旧单有设备任务才可推断已核实过续期。
export const parkingStageFields = `
  command->'externalRenewal' AS "externalRenewal",command ? 'legacyReconciliation' AS "legacyReconciled",
  command->'receiptReuse' AS "receiptReuse",
  id::text AS "requestId",command->>'downloadId' AS "downloadId",
  command#>>'{renewed,at}' AS "renewedAt",
  CASE WHEN state='payment_review' THEN COALESCE(command->>'failureStage',
    CASE WHEN command ? 'downloadId' THEN 'download' ELSE 'renewal' END) END AS "failureStage",
  CASE WHEN state='payment_review' THEN updated_at::text END AS "retryToken"`;

// 仅使用一通收费原单与停车申请的明确关联。普通泊位账单可能没有续期任务。
export const parkingReceiptSql = `SELECT ${parkingStageFields},posting_id AS "txnId",plate,state,command#>>'{renewal,endDate}' AS "endDate",
  CASE WHEN state='synced' THEN COALESCE((command->>'downloadedAt')::timestamptz,updated_at) WHEN state='payment_review' THEN updated_at END AS "receivedAt",
  CASE WHEN state='payment_review' THEN last_error END AS error
  FROM mis_parking_requests WHERE tenant_id=$1 AND posting_id=ANY($2::int[])
  ORDER BY updated_at DESC,id DESC`;
