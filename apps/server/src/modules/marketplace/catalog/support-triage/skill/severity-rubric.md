# Severity rubric

Pick the highest level whose description matches. When two seem to apply, choose the more severe one and say why.

| Level | Name | Use when | First response target |
|-------|------|----------|-----------------------|
| S1 | Critical | The product is down or unusable for many customers; data is lost, corrupted or exposed; a security vulnerability is reported; payments are charged wrongly at scale. | 1 hour, page on-call |
| S2 | High | A core feature is broken for one customer or a group with no workaround; a paying customer cannot log in; a deadline-bound customer is blocked. | 4 business hours |
| S3 | Normal | Something is broken but a workaround exists; a non-core feature fails; billing question about a single invoice. | 1 business day |
| S4 | Low | How-to questions, cosmetic issues, feature requests, feedback. | 3 business days |

Signals that raise severity by one level (not above S1):
- The customer says it affects their own customers or production traffic.
- The same problem has been reported by three or more customers today.
- The customer has already written twice about it without an answer.

Signals that never lower severity:
- The customer is polite or says "no rush".
- The problem "only" affects a free plan, when it involves data loss or security.
