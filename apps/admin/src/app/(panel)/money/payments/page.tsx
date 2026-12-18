import type { Metadata } from 'next';
import Link from 'next/link';
import { ListControls, Pager } from '@/components/list-controls';
import { Badge, Card, Empty, tableClass, tdClass, thClass } from '@/components/ui';
import { api, getCountry } from '@/lib/api';
import { nameOf, type PersonRef } from '@/lib/errands';
import { dateTime, money } from '@/lib/format';
import { PAYMENT_PURPOSE, PAYMENT_STATUS, paidHow, paymentReason, type Payment } from '@/lib/payments';
import { listLink } from '@/lib/links';

export const metadata: Metadata = { title: 'Payments' };

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'pending', label: 'Waiting' },
  { value: 'failed', label: 'Failed' },
  { value: 'mismatch', label: 'Sender name differs' },
] as const;

interface Row extends Payment {
  senderBank: string | null;
  person: PersonRef;
}

export default async function PaymentsPage({
  searchParams,
}: {
  searchParams: Promise<{ filter?: string; q?: string; before?: string }>;
}) {
  const p = await searchParams;
  const filter = FILTERS.some((f) => f.value === p.filter) ? p.filter! : 'all';
  const q = (p.q ?? '').trim().slice(0, 80);
  const country = await getCountry();
  const query = new URLSearchParams({
    country: country.code,
    filter,
    ...(q ? { q } : {}),
    ...(p.before ? { before: p.before } : {}),
  });
  const page = await api<{ payments: Row[]; next: string | null }>(`/admin/money/payments?${query}`);
  const naira = (kobo: number) => money(kobo, country.currency);
  const current = { filter, q };
  const link = (changes: Record<string, string | null>) =>
    listLink('/money/payments', current, changes, { filter: 'all' });

  return (
    <>
      <ListControls
        base="/money/payments"
        label="Filter payments"
        filters={FILTERS}
        current={filter}
        link={(f) => link({ filter: f, before: null })}
        q={q}
        searchLabel="Search payments"
        placeholder="Name, phone or reference"
        hidden={filter !== 'all' ? { filter } : undefined}
      />
      <Card padded={false}>
        {page.payments.length === 0 ? (
          <Empty title={q ? `Nothing matches “${q}”` : 'No payments here'} />
        ) : (
          <div className="overflow-x-auto">
            <table className={tableClass}>
              <thead className="border-b border-line">
                <tr>
                  <th className={thClass}>Customer</th>
                  <th className={thClass}>For</th>
                  <th className={thClass}>Status</th>
                  <th className={`${thClass} text-right`}>Paid</th>
                  <th className={`${thClass} text-right`}>Provider fee</th>
                  <th className={`${thClass} text-right`}>Given back</th>
                  <th className={thClass}>Sent from</th>
                  <th className={thClass}>When</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {page.payments.map((d) => (
                  <tr key={d.id}>
                    <td className={tdClass}>
                      <Link href={`/people/${d.person.id}`} className="font-bold hover:underline">
                        {nameOf(d.person)}
                      </Link>
                      <div className="num text-[13px] text-ink-3">{d.reference}</div>
                    </td>
                    <td className={tdClass}>
                      {d.errandId ? (
                        <Link href={`/errands/${d.errandId}`} className="font-semibold hover:underline">
                          {PAYMENT_PURPOSE[d.purpose]}
                        </Link>
                      ) : (
                        <span className="font-semibold">{PAYMENT_PURPOSE[d.purpose]}</span>
                      )}
                      <div className="text-[13px] text-ink-3">{paidHow(d)}</div>
                    </td>
                    <td className={tdClass}>
                      <Badge tone={PAYMENT_STATUS[d.status].tone}>{PAYMENT_STATUS[d.status].label}</Badge>
                      {d.failureReason ? (
                        <div className="mt-1 text-[13px] text-ink-3">{paymentReason(d.failureReason)}</div>
                      ) : null}
                    </td>
                    <td className={`${tdClass} num text-right font-semibold`}>
                      {d.paidKobo !== null ? (
                        naira(d.paidKobo)
                      ) : (
                        <span className="text-ink-3">{naira(d.amountKobo)} asked</span>
                      )}
                    </td>
                    <td className={`${tdClass} num text-right`}>{d.feesKobo !== null ? naira(d.feesKobo) : '—'}</td>
                    <td className={`${tdClass} num text-right`}>
                      {d.refundedKobo > 0 ? naira(d.refundedKobo) : <span className="text-ink-3">—</span>}
                    </td>
                    <td className={tdClass}>
                      {d.senderName ? (
                        <>
                          <div>{d.senderName}</div>
                          <div className="text-[13px] text-ink-3">{d.senderBank}</div>
                        </>
                      ) : (
                        <span className="text-ink-3">—</span>
                      )}
                      {d.senderMismatch ? (
                        <span className="mt-1 inline-block">
                          <Badge tone="warn">Name differs</Badge>
                        </span>
                      ) : null}
                    </td>
                    <td className={`${tdClass} num whitespace-nowrap text-ink-3`}>
                      {dateTime(d.createdAt, country.timezone)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Pager newest={p.before ? link({ before: null }) : null} older={page.next ? link({ before: page.next }) : null} />
    </>
  );
}
