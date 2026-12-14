import type { ReactNode } from 'react'
import { Modal } from '@heroui/react'

export default function Dialog({ open, onChange, title, children, footer }: { open: boolean; onChange: (v: boolean) => void; title: string; children: ReactNode; footer?: ReactNode }) {
  return <Modal.Backdrop isOpen={open} onOpenChange={onChange}><Modal.Container size="lg"><Modal.Dialog className="console-dialog"><Modal.CloseTrigger aria-label="关闭弹窗" /><Modal.Header><Modal.Heading>{title}</Modal.Heading></Modal.Header><Modal.Body>{children}</Modal.Body>{footer && <Modal.Footer>{footer}</Modal.Footer>}</Modal.Dialog></Modal.Container></Modal.Backdrop>
}
