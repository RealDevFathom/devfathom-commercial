import { reportRatePercent } from './report-kpi-flags';
export const CHARTS = {
  purchaseDay: 'Purchases and sales by day',
  purchaseSupplier: 'Purchases by supplier',
  supplierReturn: 'Returns to suppliers',
  creditDay: 'Credit given and collected by day',
  creditCustomer: 'Customers given the most credit',
  creditAge: 'Overdue credit by age',
  cashDay: 'Cash over and short by day',
  cashShift: 'Cash over and short by shift',
  cashCashier: 'Cash over and short by cashier',
  stockDay: 'Stock value by day',
  stockCategory: 'Stock value by category',
  stockExpiry: 'Stock expiring soon',
  slowUnits: 'Slowest selling medicines',
  stockout: 'Out of stock',
  importedDay: 'Imported sales and refunds by day',
  importedRate: 'Imported refund rate',
  importedWeekday: 'Imported sales and refunds by weekday',
  profitDay: 'Gross profit by day',
  marginDay: 'Gross margin by day',
  profitCategory: 'Gross profit by category',
  topMargin: 'Medicines with the highest margin',
  bottomMargin: 'Medicines with the lowest margin',
  salesDay: 'Sales by day',
  salesHour: 'Sales by hour',
  salesWeekday: 'Sales by weekday',
  salesPayment: 'Sales by payment method',
  salesCashier: 'Sales by cashier',
  salesCategory: 'Sales by category',
  returnsDay: 'Refunds and sales by day',
  returnRate: 'Return rate',
  returnMedicine: 'Top returned medicines',
  physicalReason: 'Reasons for returns',
  returnReason: 'Reasons for refunds',
} as const;
export type ChartId = keyof typeof CHARTS;
export const RANKED_FIGURE_LIMIT = 5000;
export function isRankedChart(chart: ChartId) {
  return (
    chart === 'topMargin' ||
    chart === 'bottomMargin' ||
    chart === 'returnMedicine' ||
    chart === 'slowUnits' ||
    chart === 'creditCustomer' ||
    chart === 'stockout'
  );
}
export const REPORT_CHARTS = {
  Sales: ['salesDay', 'salesHour', 'salesWeekday', 'salesPayment', 'salesCashier', 'salesCategory'],
  Returns: ['returnsDay', 'returnRate', 'returnMedicine', 'physicalReason', 'returnReason'],
  Profit: ['profitDay', 'marginDay', 'profitCategory', 'topMargin', 'bottomMargin'],
  Purchasing: ['purchaseDay', 'purchaseSupplier', 'supplierReturn'],
  Stock: ['stockDay', 'stockCategory', 'stockExpiry', 'slowUnits', 'stockout'],
  'Customers and credit': ['creditDay', 'creditCustomer', 'creditAge'],
  'Cash and shifts': ['cashDay', 'cashShift', 'cashCashier'],
  'Imported history': ['importedDay', 'importedRate', 'importedWeekday'],
} as const satisfies Record<string, readonly ChartId[]>;
export function cashOrRefundChart(chart: ChartId) {
  return (
    liveCashOrRefundChart(chart) || REPORT_CHARTS['Imported history'].some((id) => id === chart)
  );
}
export function liveCashOrRefundChart(chart: ChartId) {
  return (
    REPORT_CHARTS.Returns.some((id) => id === chart) ||
    REPORT_CHARTS['Cash and shifts'].some((id) => id === chart)
  );
}
export type ChartRow = {
  key: string;
  label: string;
  value: number | null;
  base: number;
  amount: number;
  excluded: number;
};
export function chartValue(chart: ChartId, amount: number, base: number) {
  if (
    chart === 'returnRate' ||
    chart === 'importedRate' ||
    chart === 'marginDay' ||
    chart === 'topMargin' ||
    chart === 'bottomMargin'
  )
    return reportRatePercent(amount, base);
  return amount;
}
