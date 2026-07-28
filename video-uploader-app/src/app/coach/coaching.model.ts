export type BookingStatus = 'pending' | 'accepted' | 'declined' | 'cancelled';

export interface CoachOffer {
  id: string;
  coach_id: string;
  title: string | null;
  duration_minutes: number;
  price: number;
  created_at: string;
}

export interface BookingRequest {
  id: string;
  player_id: string;
  coach_id: string;
  offer_id: string;
  status: BookingStatus;
  created_at: string;
  responded_at: string | null;
}

/** booking_requests row with embedded offer + related profile display name. */
export interface BookingRequestDetailed extends BookingRequest {
  offer: CoachOffer | null;
  player: { display_name: string | null } | null;
  coach: { display_name: string | null } | null;
}
