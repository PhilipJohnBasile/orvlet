# Design outline

## Module: billing
Files: `src/billing/**`, `src/billing.ts`
Actors: Invoicer, PaymentGateway
Interfaces:
- `export function charge(amount: number): Receipt`
- `export interface Receipt`
- `export class Ledger`
