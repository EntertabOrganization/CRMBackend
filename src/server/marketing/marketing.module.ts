import { Module } from '@nestjs/common';
import { nestControllers } from '../process-platform/nest-adapter';
import { marketingPublicRouter, marketingRouter } from './routes';

/** Nest wrapper kept apart from the routes so the Next.js API routes never bundle @nestjs/common. */
export class MarketingModule {}
Module({ controllers: [...nestControllers(marketingRouter), ...nestControllers(marketingPublicRouter)] })(MarketingModule);
