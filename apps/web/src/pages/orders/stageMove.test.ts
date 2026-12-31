// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Pins what staff are told before a timeline move, above all about money and the visit. */

import { describe, it, expect } from 'vitest';
import { stageMovePrompt, transfersReturnedFrom, visitRemovedByMove, type StageMove } from './stageMove';

const move = (over: Partial<StageMove> = {}): StageMove => ({
  label: 'In Progress',
  backward: true,
  reversesConfirmation: false,
  confirmsOrder: false,
  removedVisitDate: null,
  removedPayments: [],
  ...over,
});

describe('visitRemovedByMove', () => {
  const visit = { appointment_date: '2027-01-05' };

  it('names the visit only when the move removes it', () => {
    expect(visitRemovedByMove(visit, 'in_progress')).toBe('2027-01-05');
    expect(visitRemovedByMove(visit, 'draft')).toBe('2027-01-05');
    expect(visitRemovedByMove(visit, 'ready')).toBeNull();
    expect(visitRemovedByMove(visit, 'installed')).toBeNull();
    expect(visitRemovedByMove(null, 'draft')).toBeNull();
    expect(visitRemovedByMove(undefined, 'draft')).toBeNull();
  });
});

describe('stageMovePrompt', () => {
  it('says the visit goes, that nobody is emailed, and how to tell the customer', () => {
    const { message } = stageMovePrompt(move({ removedVisitDate: '2027-01-05' }));
    expect(message).toBe(
      'The order moves back to "In Progress". Later-stage progress is cleared. ' +
        'The installation visit on January 5, 2027 is removed and the customer is not emailed. ' +
        'To tell them, cancel here and remove the visit under Appointments first.'
    );
  });

  it('lists every payment the move takes off, and where each one goes', () => {
    const prompt = stageMovePrompt(
      move({
        label: 'Sent',
        reversesConfirmation: true,
        removedPayments: [
          { amount: 500, paid_on: '2026-07-04', note: 'e-Transfer from Ada', etransfers: [{ id: 't1', sender: 'Ada Kaya' }] },
          { amount: 20.5, paid_on: '2026-07-05', note: ' cash ', etransfers: [] },
        ],
      })
    );
    expect(prompt).toEqual({
      title: 'Reverse the confirmation and take off 2 payments?',
      message:
        'The order moves back to "Sent". Later-stage progress is cleared.\n\n' +
        'These come off the order, and the customer is not emailed:\n' +
        '• $500.00 e-Transfer from Ada Kaya, July 4, 2026. Goes back to the pending list.\n' +
        '• $20.50 entered by hand, July 5, 2026, "cash". Not in the pending list: enter it again if you keep the money.',
      confirmLabel: 'Take off and move back',
      tone: 'danger',
    });
  });

  it('counts one payment as one and names an unknown sender', () => {
    const { title, message } = stageMovePrompt(
      move({
        reversesConfirmation: true,
        removedPayments: [{ amount: 5, paid_on: '2026-07-04', note: '', etransfers: [{ id: 't1', sender: '' }] }],
      })
    );
    expect(title).toBe('Reverse the confirmation and take off 1 payment?');
    expect(message).toContain('$5.00 e-Transfer from an unknown sender, July 4, 2026.');
  });

  it('keeps the existing wording for moves without a visit', () => {
    expect(stageMovePrompt(move())).toEqual({
      title: 'Move back to "In Progress"?',
      message: 'The order moves back to "In Progress". Later-stage progress is cleared.',
      confirmLabel: 'Move back',
      tone: 'danger',
    });
    expect(stageMovePrompt(move({ label: 'Sent', reversesConfirmation: true })).title).toBe('Reverse the confirmation?');
    expect(stageMovePrompt(move({ backward: false, confirmsOrder: true }))).toMatchObject({
      title: 'Confirm this order?',
      confirmLabel: 'Confirm order',
      tone: 'primary',
    });
    expect(stageMovePrompt(move({ backward: false, label: 'Ready' })).confirmLabel).toBe('Move');
  });
});

describe('transfersReturnedFrom', () => {
  const pending = [
    { id: 't1', order_id: 'o1' },
    { id: 't2', order_id: 'o2' },
    { id: 't3', order_id: null },
  ];

  it('offers only the transfers that came off this order, once it is confirmed again', () => {
    expect(transfersReturnedFrom(pending, 'o1', 'awaiting_payment').map((t) => t.id)).toEqual(['t1']);
    expect(transfersReturnedFrom(pending, 'o1', 'sent')).toEqual([]);
    expect(transfersReturnedFrom(undefined, 'o1', 'ready')).toEqual([]);
  });
});
