import { Module } from '@nestjs/common';
import { nestControllers } from '../process-platform/nest-adapter';
import { hrRouter } from './routes';

/** Nest wrapper kept apart from the routes so the Next.js API routes never bundle @nestjs/common. */
export class HrModule {}
Module({ controllers: nestControllers(hrRouter) })(HrModule);
