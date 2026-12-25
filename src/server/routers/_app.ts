import {
  hotelCentralRouter,
  hotelAgentsRouter,
  hotelChannelsRouter,
  hotelApiRouter,
} from './hotel-distribution';
import { hotelMaintenanceRouter } from './hotel-maintenance';
import { hotelReportsRouter } from './hotel-night-audit';
import { hotelNightAuditRouter } from './hotel-night-audit';
import { hotelPaymentsRouter } from './hotel-payments';
import { hotelHousekeepingRouter } from './hotel-housekeeping';
import { hotelFoliosRouter } from './hotel-folios';
import { hotelReservationsRouter } from './hotel-reservations';
import { hotelFrontDeskRouter } from './hotel-front-desk';
import { hotelEventsRouter } from './hotel-events';
import { pharmacyCamerasRouter } from './pharmacy-cameras';
import { pharmacyMarketingRouter } from './pharmacy-marketing';
import { router } from '../trpc';
import { hotelPropertyRouter } from './hotel-property';
import { hotelJourneysRouter, hotelMarketingRouter } from './hotel-journeys';
import { hotelRatesRouter } from './hotel-rates';
import { restaurantPromotionsRouter } from './restaurant-promotions';
import { platformHealthRouter } from './platform-health';
import { platformAIUsageRouter } from './platform-ai-usage';
import { pharmacyOfflineRouter } from './pharmacy-offline';
import { dashboardRouter } from './dashboard';
import { projectsRouter } from './projects';
import { financeRouter } from './finance';
import { operationalFinanceRouter } from './operational-finance';
import { clientsRouter } from './clients';
import { chatRouter } from './chat';
import { teamRouter } from './team';
import { trelloImportRouter } from './trello-import';
import { meetingsRouter } from './meetings';
import { apiTokensRouter } from './api-tokens';
import { notesRouter } from './notes';
import { searchRouter } from './search';
import { teamStatsRouter } from './team-stats';
import { invitationsRouter } from './invitations';
import { auditRouter } from './audit';
import { resignationsRouter } from './resignations';
import { passwordResetRouter } from './password-reset';
import { reviewsRouter } from './reviews';
import { twoFactorRouter } from './two-factor';
import { approvalAuthenticatorRouter } from './approval-authenticator';
import { webhooksRouter } from './webhooks';
import { emailRouter } from './email';
import { organizationAdminRouter } from './organization-admin';
import { restaurantStaffRouter } from './restaurant-staff';
import { restaurantShiftsRouter } from './restaurant-shifts';
import { restaurantDevicesRouter } from './restaurant-devices';
import { restaurantCamerasRouter } from './restaurant-cameras';
import { restaurantCatalogRouter } from './restaurant-catalog';
import { restaurantMenusRouter } from './restaurant-menus';
import { restaurantMenuImportRouter } from './restaurant-menu-import';
import { restaurantFloorRouter } from './restaurant-floor';
import { restaurantOrdersRouter } from './restaurant-orders';
import { restaurantBillsRouter } from './restaurant-bills';
import { restaurantCashRouter } from './restaurant-cash';
import { restaurantPaymentsRouter } from './restaurant-payments';
import { restaurantInventoryRouter } from './restaurant-inventory';
import { restaurantPurchasingRouter } from './restaurant-purchasing';
import { restaurantJobsRouter } from './restaurant-jobs';
import { restaurantSopRouter } from './restaurant-sop';
import { restaurantSopExecutionRouter } from './restaurant-sop-execution';
import { restaurantNotificationsRouter } from './restaurant-notifications';
import { restaurantCustomersRouter } from './restaurant-customers';
import { restaurantLoyaltyRouter } from './restaurant-loyalty';
import { restaurantInsightsRouter } from './restaurant-insights';
import { restaurantTaxRouter } from './restaurant-tax';
import { restaurantDashboardRouter } from './restaurant-dashboard';
import { restaurantReportsRouter } from './restaurant-reports';
import { restaurantBranchesRouter } from './restaurant-branches';
import { restaurantDeliveryRouter } from './restaurant-delivery';
import { restaurantCateringRouter } from './restaurant-catering';
import { restaurantGrowthRouter } from './restaurant-growth';
import { pharmacyMedicineRouter } from './pharmacy-medicine';
import { pharmacyPurchasingTransport } from './pharmacy-purchasing';
import { pharmacyPackLabelRouter } from './pharmacy-pack-label';
import { pharmacyInvoiceCaptureRouter } from './pharmacy-invoice-capture';
import { pharmacyWarehouseRouter } from './pharmacy-warehouse';
import { pharmacyInventoryRouter } from './pharmacy-inventory';
import { pharmacyOwnerImportRouter } from './pharmacy-owner-import';
import { pharmacyPrescriptionsRouter } from './pharmacy-prescriptions';
import { pharmacySupplierComplianceRouter } from './pharmacy-supplier-compliance';
import { pharmacyPharmacistCheckRouter } from './pharmacy-pharmacist-check';
import { pharmacyRxSoloShiftRouter } from './pharmacy-rx-solo-shift';
import { pharmacyPinRouter } from './pharmacy-pin';
import { pharmacyDispensingRouter } from './pharmacy-dispensing';
import { pharmacySafetyRouter } from './pharmacy-safety';
import { pharmacySopRouter } from './pharmacy-sop';
import { pharmacyPrintingRouter } from './pharmacy-printing';
import { pharmacySalesRouter } from './pharmacy-sales';
import { pharmacyCardTerminalRouter } from './pharmacy-card-terminal';
import { pharmacyProviderRefundsRouter } from './pharmacy-provider-refunds';
import { pharmacyBranchAssignmentsRouter } from './pharmacy-branch-assignments';
import { pharmacyReportsRouter } from './pharmacy-reports';
import { pharmacyFinanceRouter } from './pharmacy-finance';
import { pharmacyGeneralJournalRouter } from './pharmacy-general-journal';
import { pharmacyApInvoicesRouter } from './pharmacy-ap-invoices';
import { pharmacyOnboardingRouter } from './pharmacy-onboarding';
import { pharmacyOrderingRouter } from './pharmacy-ordering';
import { pharmacySupplierLinksRouter } from './pharmacy-supplier-links';
import { pharmacySupplierPriceListsRouter } from './pharmacy-supplier-price-lists';
import { pharmacyAccessRouter } from './pharmacy-access';
import { aiSettingsRouter } from './ai-settings';

import { walletCardsRouter } from './wallet-cards';

export const appRouter = router({
  walletCards: walletCardsRouter,
  aiSettings: aiSettingsRouter,
  hotelProperty: hotelPropertyRouter,
  hotelCentral: hotelCentralRouter,
  hotelAgents: hotelAgentsRouter,
  hotelChannels: hotelChannelsRouter,
  hotelApi: hotelApiRouter,
  hotelJourneys: hotelJourneysRouter,
  hotelMarketing: hotelMarketingRouter,
  hotelRates: hotelRatesRouter,
  hotelMaintenance: hotelMaintenanceRouter,
  hotelReports: hotelReportsRouter,
  hotelNightAudit: hotelNightAuditRouter,
  hotelPayments: hotelPaymentsRouter,
  hotelHousekeeping: hotelHousekeepingRouter,
  hotelFolios: hotelFoliosRouter,
  hotelReservations: hotelReservationsRouter,
  hotelFrontDesk: hotelFrontDeskRouter,
  hotelEvents: hotelEventsRouter,
  restaurantPromotions: restaurantPromotionsRouter,
  platformHealth: platformHealthRouter,
  platformAIUsage: platformAIUsageRouter,
  pharmacyOffline: pharmacyOfflineRouter,
  dashboard: dashboardRouter,
  projects: projectsRouter,
  finance: financeRouter,
  operationalFinance: operationalFinanceRouter,
  clients: clientsRouter,
  chat: chatRouter,
  team: teamRouter,
  trelloImport: trelloImportRouter,
  meetings: meetingsRouter,
  apiTokens: apiTokensRouter,
  notes: notesRouter,
  search: searchRouter,
  teamStats: teamStatsRouter,
  invitations: invitationsRouter,
  audit: auditRouter,
  resignations: resignationsRouter,
  passwordReset: passwordResetRouter,
  reviews: reviewsRouter,
  twoFactor: twoFactorRouter,
  approvalAuthenticator: approvalAuthenticatorRouter,
  webhooks: webhooksRouter,
  email: emailRouter,
  organizationAdmin: organizationAdminRouter,
  restaurantStaff: restaurantStaffRouter,
  restaurantShifts: restaurantShiftsRouter,
  restaurantDevices: restaurantDevicesRouter,
  restaurantCameras: restaurantCamerasRouter,
  restaurantCatalog: restaurantCatalogRouter,
  restaurantMenus: restaurantMenusRouter,
  restaurantMenuImport: restaurantMenuImportRouter,
  restaurantFloor: restaurantFloorRouter,
  restaurantOrders: restaurantOrdersRouter,
  restaurantBills: restaurantBillsRouter,
  restaurantCash: restaurantCashRouter,
  restaurantPayments: restaurantPaymentsRouter,
  restaurantInventory: restaurantInventoryRouter,
  restaurantPurchasing: restaurantPurchasingRouter,
  restaurantJobs: restaurantJobsRouter,
  restaurantSop: restaurantSopRouter,
  restaurantSopExecution: restaurantSopExecutionRouter,
  restaurantNotifications: restaurantNotificationsRouter,
  restaurantCustomers: restaurantCustomersRouter,
  restaurantLoyalty: restaurantLoyaltyRouter,
  restaurantInsights: restaurantInsightsRouter,
  restaurantTax: restaurantTaxRouter,
  restaurantDashboard: restaurantDashboardRouter,
  restaurantReports: restaurantReportsRouter,
  restaurantBranches: restaurantBranchesRouter,
  restaurantDelivery: restaurantDeliveryRouter,
  restaurantCatering: restaurantCateringRouter,
  restaurantGrowth: restaurantGrowthRouter,
  pharmacyMedicine: pharmacyMedicineRouter,
  pharmacyPurchasing: pharmacyPurchasingTransport,
  pharmacyPackLabel: pharmacyPackLabelRouter,
  pharmacyInvoiceCapture: pharmacyInvoiceCaptureRouter,
  pharmacyInventory: pharmacyInventoryRouter,
  pharmacyWarehouse: pharmacyWarehouseRouter,
  pharmacyOwnerImport: pharmacyOwnerImportRouter,
  pharmacyPrescriptions: pharmacyPrescriptionsRouter,
  pharmacySupplierCompliance: pharmacySupplierComplianceRouter,
  pharmacyPharmacistCheck: pharmacyPharmacistCheckRouter,
  pharmacyRxSoloShift: pharmacyRxSoloShiftRouter,
  pharmacyPin: pharmacyPinRouter,
  accountPin: pharmacyPinRouter,
  pharmacyDispensing: pharmacyDispensingRouter,
  pharmacySafety: pharmacySafetyRouter,
  pharmacySop: pharmacySopRouter,
  pharmacySales: pharmacySalesRouter,
  pharmacyCardTerminal: pharmacyCardTerminalRouter,
  pharmacyProviderRefunds: pharmacyProviderRefundsRouter,
  pharmacyPrinting: pharmacyPrintingRouter,
  pharmacyBranchAssignments: pharmacyBranchAssignmentsRouter,
  pharmacyReports: pharmacyReportsRouter,
  pharmacyCameras: pharmacyCamerasRouter,
  pharmacyMarketing: pharmacyMarketingRouter,
  pharmacyFinance: pharmacyFinanceRouter,
  pharmacyGeneralJournal: pharmacyGeneralJournalRouter,
  pharmacyApInvoices: pharmacyApInvoicesRouter,
  pharmacyOnboarding: pharmacyOnboardingRouter,
  pharmacyOrdering: pharmacyOrderingRouter,
  pharmacySupplierLinks: pharmacySupplierLinksRouter,
  pharmacySupplierPriceLists: pharmacySupplierPriceListsRouter,
  pharmacyAccess: pharmacyAccessRouter,
});

export type AppRouter = typeof appRouter;
