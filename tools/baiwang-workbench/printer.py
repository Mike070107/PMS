import ctypes
import tempfile
from ctypes import wintypes
from pathlib import Path

import pymupdf
import win32con
import win32gui
import win32print
import win32ui
from PIL import Image, ImageWin

from workflow import PrinterUnavailable


class DocInfo(ctypes.Structure):
    _fields_ = [("cbSize",ctypes.c_int),("lpszDocName",wintypes.LPCWSTR),
                ("lpszOutput",wintypes.LPCWSTR),("lpszDatatype",wintypes.LPCWSTR),("fwType",wintypes.DWORD)]


def default_device():
    name = win32print.GetDefaultPrinter()
    handle = win32print.OpenPrinter(name)
    try:
        data = win32print.GetPrinter(handle,2)
        return {"name":name,"offline":bool(data["Status"] & 0x80 or data["Attributes"] & 0x400)}
    finally:
        win32print.ClosePrinter(handle)


def a4_sheet(raw):
    mm = 72 / 25.4
    with pymupdf.open(stream=raw,filetype="pdf") as src, pymupdf.open() as dst:
        if not 1 <= len(src) <= 50:
            raise ValueError("原票页数异常")
        for i in range(len(src)):
            sheet = dst.new_page(width=210*mm,height=297*mm)
            sheet.show_pdf_page(pymupdf.Rect(7*mm,5*mm,203*mm,144.5*mm),src,i,keep_proportion=True)
        return dst.tobytes(garbage=3,deflate=True)


def send_original(raw, expected_device, number, *, driver_test):
    device = default_device()
    name = device["name"]
    if device["offline"] or name != expected_device:
        raise PrinterUnavailable("默认打印机已变更或脱机，请恢复预览时的打印机后继续")
    if any(s in name.lower() for s in ("onenote","pdf","xps","fax")):
        raise PrinterUnavailable("默认设备为虚拟打印机，请核对设备")
    with tempfile.TemporaryDirectory(prefix="pms-print-") as folder:
        output = str(Path(folder)/"driver.prn") if driver_test else None
        sheets = a4_sheet(raw)
        handle = win32print.OpenPrinter(name)
        try:
            mode = win32print.GetPrinter(handle,2)["pDevMode"]
            mode.Copies = 1
            mode.Fields |= win32con.DM_COPIES | win32con.DM_COLOR | win32con.DM_ORIENTATION | win32con.DM_PAPERSIZE
            mode.Fields &= ~(win32con.DM_PAPERWIDTH | win32con.DM_PAPERLENGTH)
            mode.Color, mode.Orientation, mode.PaperSize = win32con.DMCOLOR_MONOCHROME, win32con.DMORIENT_PORTRAIT, win32con.DMPAPER_A4
            if win32print.DocumentProperties(0,handle,name,mode,mode,10) < 0 or mode.Copies != 1 or mode.PaperSize != win32con.DMPAPER_A4 or mode.Orientation != win32con.DMORIENT_PORTRAIT:
                raise PrinterUnavailable("驱动未接受 A4 竖向设置")
            dc = win32ui.CreateDCFromHandle(win32gui.CreateDC("WINSPOOL",name,mode))
            try:
                info = DocInfo(ctypes.sizeof(DocInfo),"PMS 发票 "+number,output,None,0)
                start = ctypes.windll.gdi32.StartDocW
                start.argtypes = (wintypes.HDC,ctypes.POINTER(DocInfo))
                start.restype = ctypes.c_int
                job = start(dc.GetHandleOutput(),ctypes.byref(info))
                if job <= 0:
                    raise PrinterUnavailable("驱动未接受打印作业")
                try:
                    w,h,x,y = (dc.GetDeviceCaps(cap) for cap in (win32con.PHYSICALWIDTH,win32con.PHYSICALHEIGHT,win32con.PHYSICALOFFSETX,win32con.PHYSICALOFFSETY))
                    with pymupdf.open(stream=sheets,filetype="pdf") as doc:
                        for page in doc:
                            px = page.get_pixmap(dpi=240,colorspace=pymupdf.csGRAY,alpha=False)
                            bitmap = ImageWin.Dib(Image.frombytes("L",(px.width,px.height),px.samples))
                            dc.StartPage()
                            bitmap.draw(dc.GetHandleOutput(),(-x,-y,w-x,h-y))
                            dc.EndPage()
                    dc.EndDoc()
                except Exception:
                    dc.AbortDoc()
                    raise
                if output:
                    import time
                    for _ in range(100):
                        if Path(output).exists() and Path(output).stat().st_size > 0:
                            break
                        time.sleep(.1)
                    else:
                        raise ValueError("未取得驱动输出")
                return job
            finally:
                dc.DeleteDC()
        finally:
            win32print.ClosePrinter(handle)
