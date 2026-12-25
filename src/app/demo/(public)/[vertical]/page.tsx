import { notFound } from 'next/navigation';
import { AgencyDemo } from '../agency';
import { demos, isDemoVertical } from '@/lib/demo/public-demos';
import { HotelDemo } from '../hotel';
import { PharmacyDemo } from '../pharmacy';
import { RestaurantDemo } from '../restaurant';
import { UniversityDemo } from '../university';

const workflows = {
  agency: AgencyDemo,
  restaurant: RestaurantDemo,
  university: UniversityDemo,
  pharmacy: PharmacyDemo,
  hotel: HotelDemo,
};

type Props = { params: Promise<{ vertical: string }> };

export async function generateMetadata({ params }: Props) {
  const { vertical } = await params;
  if (!isDemoVertical(vertical)) notFound();
  const demo = demos[vertical];
  return { title: demo.name + ' demo', description: demo.description };
}

export default async function DemoPage({ params }: Props) {
  const { vertical } = await params;
  if (!isDemoVertical(vertical)) notFound();
  const Workflow = workflows[vertical];
  return <Workflow />;
}
