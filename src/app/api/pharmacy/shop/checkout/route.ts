import { storeCheckout } from '@/lib/pharmacy/store/checkout/http';
import { uploadPost } from '@/lib/uploads/multipart-request';

export const runtime = 'nodejs';
export const POST = uploadPost(storeCheckout);
export {
  uploadMethodResponse as GET,
  uploadMethodResponse as HEAD,
  uploadMethodResponse as PUT,
  uploadMethodResponse as PATCH,
  uploadMethodResponse as DELETE,
  uploadMethodResponse as OPTIONS,
} from '@/lib/uploads/multipart-request';
