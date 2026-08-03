import { createContext, useContext } from 'react';

export const PatientContext = createContext(null);

/**
 * Whose record the UI is showing. `patientId` is undefined when you're looking
 * at your own, which is exactly what the API expects (no query param).
 */
export function usePatient() {
  const ctx = useContext(PatientContext);
  if (!ctx) throw new Error('usePatient must be used inside PatientContext');
  return {
    ...ctx,
    patientId: ctx.viewing?.patientId,
    canEdit: ctx.viewing ? ctx.viewing.canEdit : true,
    displayName: ctx.viewing ? ctx.viewing.name : ctx.user.name,
  };
}
