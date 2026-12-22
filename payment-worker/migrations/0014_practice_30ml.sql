-- Add only the new Vol. 0 30ml option. Preserve existing courses, orders and slot IDs.
-- Mirror the Mini Work practice-room time windows and capacity; copy no reservations.
INSERT INTO courses(id,series,course,variant,price,capacity,unit,mode,required_slots,max_slots,contest,enabled)
VALUES('practice-30ml','氣味藝術序曲系列','Vol. 0｜氣味自修室','Standard Work｜30ml 基本瓶器',1350,6,'位','single',1,1,0,1)
ON CONFLICT(id) DO NOTHING;
INSERT INTO slots(id,course_id,date,time,starts_at,capacity,booked,status)
SELECT 'practice30-'||s.id,'practice-30ml',s.date,s.time,s.starts_at,s.capacity,0,s.status
FROM slots s JOIN courses c ON c.id=s.course_id
WHERE c.series='氣味藝術序曲系列' AND c.course='Vol. 0｜氣味自修室'
  AND c.variant='Mini Work｜10ml 基本瓶器' AND s.date>='2026-12-22'
ON CONFLICT(id) DO NOTHING;
