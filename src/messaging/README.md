# Messaging

Sends the vacancy requests intake queues (`src/intake/vacancy.ts`) to landlords, by email or text, and takes their answers on a link. Built 2026-11-24 (migration 026). Synthetic data only. **Nothing is sent to anyone:** the only sender is a stand-in that writes messages to a file.

## How it works

1. `npm run vacancy:send` makes the requests that are due (`requestDueConfirmations`) and then sends every open request (`listOpenRequests`, in its order) that has not been sent (`sendOpenRequests` in `deliver.ts`).
2. Each send is one row in `vacancy_deliveries`, written in its own transaction before the message is handed to the sender: where it went, by which sender, the SHA-256 of a new random link token, and when the link lapses. The result (sent or failed, with the sender's reference or reason) is written after, once.
3. The message (`compose.ts`) names the unit's address and the disaster, asks one question, and carries the link `<owner screen>/answer/<token>`.
4. The link opens a page on the owner screen (`src/owner/screen`) with the address and two choices. No sign-in: the person asked may be a listing agent with no account. The answer goes through `answerVacancyRequest`, the same rules any answer follows, and the confirmation names the delivery it came through (`vacancy_confirmations.delivery_id`).

| Case | What happens |
|---|---|
| A request already sent | Not sent again. |
| An attempt whose result was never written (the process stopped between handing the message over and writing the result) | Never sent again by itself. The landlord may have the message; two for one request are worse than none. A person decides. Nothing lists these for a person yet. |
| The sender refused | Tried again on a later run, up to 3 attempts, then left. |
| The landlord's contact has no address for the channel | Skipped. |
| The owner said "Still available" on the owner screen after the request was made | The request is no longer open, so it is not sent. |
| A link used a second time, or after it lapses (72 hours), or a link from a refused attempt | Answers nothing. The page says why. |
| A request sent to a contact whose record was later taken off the unit | The answer is refused (migration 024). |

## Settings (`deliver.ts`, `DEFAULT_DELIVERY_POLICY`, version `delivery-2026-11-24`)

| Setting | Default | Basis |
|---|---|---|
| A link works for | 72 hours from sending | As long as a confirmation stays fresh enough to match on (`vacancyMaxAgeHours`). Our choice. |
| Attempts for one request | 3 | None. Our choice. |

## What is kept, and what is not

- The destination is kept in the delivery row, as the landlord's contact is kept in `landlords`. It is never written to the audit log.
- The token is never kept. A copy of the table answers nothing.
- An answer given on a link is recorded under `landlord: answer link`, with the delivery id. Who held the link when it was used is not known.

## Commands

```
npm run vacancy:send -- --disaster DR-0000 --answer-url <owner screen address> --outbox <directory> [--limit 200] [--every-minutes 15]
```

Needs `SERVICE_DATABASE_URL`. `--every-minutes` repeats until stopped, one run at a time. It is the only scheduler; nothing starts it.

## What is not built

- **A real sender.** No email or text service is chosen. One would need to run inside the federal boundary and be FEMA's to choose. Its interface is `MessageSender` (`sender.ts`).
- **Replies by text** ("YES"), **opting out** ("STOP"), and **bounces and complaints.** A text message carries no opt-out line because nothing acts on one. Real text messaging in the United States needs opt-out handling and carrier registration before it can be used.
- **A page or list for a person** showing attempts whose result is unknown, requests out of attempts, and requests with no contact.
- **Answering by phone**, by a person working the queue.
- **Languages other than English.**
- **The wording and the name messages are sent under** are ours, not FEMA's.

How this can go wrong is in `docs/ASSUMPTIONS.md` under "Vacancy messages".
