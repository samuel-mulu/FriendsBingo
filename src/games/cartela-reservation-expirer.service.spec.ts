import { findUnscopedRelationCount } from '../common/performance/relation-count-guard';
import { CartelaReservationExpirerService } from './cartela-reservation-expirer.service';

describe('CartelaReservationExpirerService.expireDueReservations', () => {
  function build(params: {
    due: Array<{
      id: string;
      gameSessionId: string;
      cartelaId: string;
      number: number;
    }>;
    sessions: Array<{
      id: string;
      status: string;
      category: string;
      cartelaCount?: number;
    }>;
  }) {
    const sessionFindMany = jest.fn((args: unknown) => {
      expect(findUnscopedRelationCount('GameSession', 'findMany', args)).toBe(
        null,
      );
      return Promise.resolve(
        params.sessions.map((session) => ({
          id: session.id,
          status: session.status,
          gameSlotId: `slot-${session.id}`,
          prizeAmount: { toString: () => '120.00' },
          gameSlot: { category: session.category },
        })),
      );
    });
    const cartelaGroupBy = jest.fn(() =>
      Promise.resolve(
        params.sessions
          .filter((session) => session.cartelaCount != null)
          .map((session) => ({
            gameSessionId: session.id,
            _count: { _all: session.cartelaCount },
          })),
      ),
    );
    const updateMany = jest.fn(() => Promise.resolve({ count: 0 }));
    const prisma = {
      gameCartelaReservation: {
        findMany: jest.fn(() =>
          Promise.resolve(
            params.due.map((reservation) => ({
              id: reservation.id,
              gameSessionId: reservation.gameSessionId,
              cartelaId: reservation.cartelaId,
              cartela: { number: reservation.number },
            })),
          ),
        ),
        findFirst: jest.fn(() => Promise.resolve(null)),
        updateMany,
      },
      gameSession: { findMany: sessionFindMany },
      gameCartela: { groupBy: cartelaGroupBy },
    };
    const realtime = { emitSessionCartelasUpdated: jest.fn() };
    const registrationStateCache = {
      invalidate: jest.fn(),
      invalidateReadySessionsInPool: jest.fn(() => Promise.resolve()),
    };
    const service = new CartelaReservationExpirerService(
      prisma as never,
      realtime as never,
      registrationStateCache as never,
    );
    return {
      service,
      prisma,
      realtime,
      registrationStateCache,
      cartelaGroupBy,
      updateMany,
    };
  }

  it('expires due holds and emits the same per-session payloads', async () => {
    const {
      service,
      realtime,
      registrationStateCache,
      cartelaGroupBy,
      updateMany,
    } = build({
      due: [
        { id: 'r1', gameSessionId: 's1', cartelaId: 'c1', number: 11 },
        { id: 'r2', gameSessionId: 's1', cartelaId: 'c2', number: 22 },
        { id: 'r3', gameSessionId: 's2', cartelaId: 'c3', number: 33 },
      ],
      sessions: [
        { id: 's1', status: 'READY', category: 'NORMAL', cartelaCount: 6 },
        { id: 's2', status: 'FINISHED', category: 'NORMAL' },
      ],
    });

    await service.expireDueReservations();

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['r1', 'r2', 'r3'] } },
      data: { status: 'EXPIRED' },
    });
    // Unfiltered count, as before (`_count: { gameCartelas: true }`).
    expect(cartelaGroupBy).toHaveBeenCalledWith({
      by: ['gameSessionId'],
      where: { gameSessionId: { in: ['s1', 's2'] } },
      _count: { _all: true },
    });
    expect(registrationStateCache.invalidate).toHaveBeenCalledWith('s1');
    expect(registrationStateCache.invalidate).toHaveBeenCalledWith('s2');
    expect(realtime.emitSessionCartelasUpdated).toHaveBeenCalledWith({
      sessionId: 's1',
      slotId: 'slot-s1',
      prizeAmount: '120.00',
      registeredCartelasCount: 6,
      changes: [
        { cartelaId: 'c1', cartelaNumber: 11, owner: 'AVAILABLE' },
        { cartelaId: 'c2', cartelaNumber: 22, owner: 'AVAILABLE' },
      ],
    });
    expect(realtime.emitSessionCartelasUpdated).toHaveBeenCalledWith({
      sessionId: 's2',
      slotId: 'slot-s2',
      prizeAmount: '120.00',
      registeredCartelasCount: 0,
      changes: [{ cartelaId: 'c3', cartelaNumber: 33, owner: 'AVAILABLE' }],
    });
  });

  it('does not touch sessions or counts when nothing is due', async () => {
    const { service, prisma, cartelaGroupBy, updateMany } = build({
      due: [],
      sessions: [],
    });

    await service.expireDueReservations();

    expect(updateMany).not.toHaveBeenCalled();
    expect(prisma.gameSession.findMany).not.toHaveBeenCalled();
    expect(cartelaGroupBy).not.toHaveBeenCalled();
  });
});
