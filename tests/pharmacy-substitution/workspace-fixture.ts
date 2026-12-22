import { useState } from 'react';

// Synthetic workspace used only by the isolated browser bundle.
const lines = [
  ['bill-a', 'line-a1'],
  ['bill-b', 'line-b1'],
  ['bill-b', 'line-b2'],
].map(([saleId, saleLineId]) => ({
  id: `review-${saleLineId}`,
  prescriptionLineId: `rx-${saleLineId}`,
  saleLineId,
  saleId,
  billReference: saleId === 'bill-a' ? 'North · Receipt 417' : 'North · Receipt 418',
  saleLineNumber: saleLineId === 'line-b2' ? 2 : 1,
  line: {
    presentationId: 'original',
    presentation: { id: 'original', presentation: 'Original tablet' },
    medicine: {
      productName: 'Synthetic medicine',
      presentations: [{ id: 'alternate', presentation: 'Alternate tablet' }],
    },
    prescription: { patient: null },
  },
}));

export const trpc = {
  pharmacyDispensing: {
    substitutionWorkspace: {
      useQuery: () => ({ data: { canRecord: true, canViewPatients: false, lines } }),
    },
    recordSubstitution: {
      useMutation: function useMutation() {
        const [isSuccess, setSuccess] = useState(false);
        return {
          isSuccess,
          reset: () => setSuccess(false),
          mutate(input: unknown) {
            window.dispatchEvent(new CustomEvent('synthetic-substitution', { detail: input }));
            setSuccess(true);
          },
        };
      },
    },
  },
};
