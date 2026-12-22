CREATE TRIGGER hotel_event_payments_append_only BEFORE UPDATE OR DELETE ON "hotel_event_payments"
  FOR EACH ROW EXECUTE FUNCTION hotel_money_append_only();
