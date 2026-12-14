# RRS WhatsApp customer replies

The CRM receives the signed WhatsApp webhook. With the account policy enabled, a new, eligible customer text can receive one service reply without a separate message approval. A customer message never grants ongoing contact consent. Marketing, broadcast, template, proactive follow-up and manual replies still use their existing controls. No historical thread is scanned or replayed.

## Operating the channel

- In CRM, use the WhatsApp emergency stop to stop all sends immediately. To pause just this automation, disable or remove the Worker binding `RRS_WA_SERVICE_POLICY` on the CRM service. Pausing the shared website AI profile stops both website and WhatsApp AI.
- An assigned conversation or active human takeover takes priority. Commercial terms, pricing, warranty and safety questions receive an acknowledgement and move to the staff queue. Customers can reply “human” for help. The first automatic message identifies the assistant. Responses use the existing English customer policy.
- Verify delivery in `social_outbound_commands` and `social_message_provenance`. A queued event or provider submission alone does not prove delivery. Audit actions are `wa_service.queued`, `wa_service.result` and `wa_service.provider_reverified`. Unknown delivery outcomes are never retried by this service.
- This mode is for the existing environment-configured business sender only. It stops if the registry takes over, another WhatsApp AI profile exists, flow sending is enabled, the global flow pause is set, the channel is no longer live or the active Admin and provider evidence no longer match.
- A live sender approaching verification expiry is rechecked against Meta on a new request. Provider failure leaves the question for staff. This process cannot promote a test or stopped channel.
- Freshness is limited to five minutes from provider and CRM receipt time. Duplicate questions within two minutes, excessive frequency, revoked or suppressed contacts, unsafe input and blocked triage states do not produce automatic replies. Existing staff conversations and recent staff messages are protected.

## Release and verification

Keep the Worker binding in deployment configuration, outside Git. It is JSON containing `kind` = `wa_inbound_v1`, `enabled` = true, the CRM `org`, business phone ID as `account`, activation time `from` in epoch milliseconds, the OpenAI `model`, `profile` = `web`, active profile `revision`, passed `evaluation` ID, `fingerprint` and two public `sources` with id, numeric version and exact UTF-8 SHA-256 content hash. Never put credentials, conversation text or customer identifiers into this setting. Preserve it when deploying the Worker. Exclude private sources. A change to the profile, document versions, content, evaluation or model requires review and refreshing the binding. Recheck the cutover time when restoring service.

The existing organization daily usage counter is shared with web chat, capped at 100 model requests per Bangkok day or the lower configured amount. A request cap does not measure the USD bill.

Run `node --import tsx --test tests/whatsapp-service.test.mjs tests/rrs-product-guide.test.ts` on Node 24 from the repository root. The service tests bind a fresh in-memory database, generate signed synthetic inputs and replace the entire network transport. No account secret or real recipient is required.
