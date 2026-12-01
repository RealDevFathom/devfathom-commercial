import { uploadPost } from '@/lib/uploads/multipart-request';
import { handlePreparedUpload, readPreparedHistory } from '@/lib/pharmacy/migration/abuzar-http';
export const POST = uploadPost(handlePreparedUpload);
export const GET = readPreparedHistory;
