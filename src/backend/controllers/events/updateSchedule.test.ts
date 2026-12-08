import type { Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import { makeActor } from '../../core/actor.js';
import type { ScheduleServiceContract } from '../../core/schedules.js';
import { EventsController } from './EventsController.js';

const actor = makeActor({
    user: { id: 1, uuid: 'user-1', username: 'user1' } as never,
});
const request = (body: unknown) => ({ actor, body }) as Request;
const controller = (schedules?: Pick<ScheduleServiceContract, 'update'>) =>
    new EventsController(
        {} as never,
        {} as never,
        {} as never,
        { schedules } as never,
        {} as never,
    );

describe('update schedule route contract', () => {
    it('preserves validation and sending errors from the implementation', async () => {
        const error = {
            code: 'events_schedule_sending',
            message: 'Already sending',
        };
        await expect(
            controller({
                update: async () => {
                    throw error;
                },
            }).updateSchedule(
                request({ scheduleId: 'id', changes: {} }),
                {} as Response,
            ),
        ).rejects.toBe(error);
    });
});
