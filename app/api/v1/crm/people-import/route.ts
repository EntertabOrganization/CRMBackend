import { NextRequest } from 'next/server';
import { z } from 'zod';
import { appContext } from '@/src/server/app-context';
import { AppError, badRequest } from '@/src/server/errors';
import { readJson } from '@/src/server/request';
import { route } from '@/src/server/response';
import { requireWorkspaceContext } from '@/src/server/route-helpers';

const text = (max: number) => z.string().trim().max(max).optional();
const person = z.object({
  firstName: text(100), lastName: text(100), name: text(255), company: text(255), jobTitle: text(120),
  email: z.string().trim().email().max(254).optional(), phone: z.string().trim().regex(/^[+()\d\s.-]{5,40}$/).optional(),
  website: text(255), city: text(120), countryCode: z.string().regex(/^[A-Z]{2}$/).optional(), addressLine1: text(255),
});
const upload = z.object({ entityType: z.enum(['CONTACT', 'COMPANY']), rows: z.array(person).min(1).max(2000) });

/**
 * Imports contacts or companies from the Excel template. All rows go in one transaction: any bad row (missing name,
 * duplicate email or phone) rejects the whole file and names the row. Contacts with a company are linked to it,
 * reusing a company with the same name or creating it.
 */
export async function POST(request: NextRequest) {
  return route(async () => {
    const { user, workspaceId, actor } = await requireWorkspaceContext(request);
    const parsed = upload.safeParse(await readJson(request));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const row = typeof issue.path[1] === 'number' ? ` on row ${issue.path[1] + 2}` : '';
      throw badRequest('CRM_IMPORT_INVALID', `${String(issue.path.at(-1) ?? 'Value')}${row}: ${issue.message}`);
    }
    const { entityType, rows } = parsed.data;
    appContext.access.requireScope(actor, `crm.${entityType.toLowerCase()}.create`);
    appContext.access.requireScope(actor, 'import.create');
    return appContext.store.atomicSync(() => {
      const companies = new Map(appContext.store.state.crmCompanies
        .filter((c) => c.workspaceId === workspaceId && !c.isDeleted).map((c) => [c.name.trim().toLowerCase(), c]));
      rows.forEach((row, index) => {
        const at = index + 2;
        const communications = [
          ...(row.email ? [{ type: 'EMAIL' as const, value: row.email, isPrimary: true }] : []),
          ...(row.phone ? [{ type: 'PHONE' as const, value: row.phone, isPrimary: true }] : []),
          ...(row.website ? [{ type: 'WEB' as const, value: row.website, isPrimary: true }] : []),
        ];
        const address = { city: row.city, countryCode: row.countryCode, addressLine1: row.addressLine1 };
        try {
          if (entityType === 'COMPANY') {
            if (!row.name) throw badRequest('CRM_IMPORT_INVALID', 'Company name is required.');
            const company = appContext.crmCore.createCompany(user, workspaceId, { name: row.name, communications, ...address });
            companies.set(company.name.toLowerCase(), company);
            return;
          }
          if (!row.firstName || !row.lastName) throw badRequest('CRM_IMPORT_INVALID', 'First name and last name are required.');
          const contact = appContext.crmCore.createContact(user, workspaceId, { firstName: row.firstName, lastName: row.lastName, communications, ...address });
          if (!row.company) return;
          let company = companies.get(row.company.toLowerCase());
          if (!company) {
            appContext.access.requireScope(actor, 'crm.company.create');
            company = appContext.crmCore.createCompany(user, workspaceId, { name: row.company });
            companies.set(company.name.toLowerCase(), company);
          }
          appContext.crmCore.linkContactCompany(user, workspaceId, { contactId: contact.id, companyId: company.id, jobTitle: row.jobTitle ?? null, isPrimary: true });
        } catch (err) {
          if (err instanceof AppError) throw new AppError(err.code, `Row ${at}: ${err.message}`, err.status, err.details);
          throw err;
        }
      });
      return { count: rows.length };
    });
  });
}
