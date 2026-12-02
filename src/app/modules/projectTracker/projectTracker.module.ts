// ===================================================================
// ExtraWeb Backend - Project Tracker Module
// কাস্টম প্রজেক্ট অর্ডার + মান্থলি হিসাবরক্ষণ (Google Sheet tracker এর automated রূপ)
//
// গুরুত্বপূর্ণ: এই module পুরনো `projectclients` ও `expenses` কালেকশন-ই ব্যবহার করে
// (নতুন কালেকশন বানায় না — cluster 500 collection limit এ আছে, আর আসল ডেটা ওখানেই)।
// তাই ফিল্ডের নাম হুবহু existing ডেটার সাথে মেলানো।
//
// Flow:
//   1. ক্লায়েন্ট public form (/confirm-order) fill করে   →  status: 'request'
//   2. Admin approve করলে                                →  status: 'pending'
//   3. Admin amount/installment/delivery date বসায়        →  সব হিসাব auto
//   4. Expense আলাদা entry হয়  →  monthly summary তে profit/loss বের হয়
//
// হিসাব (Google Sheet অনুযায়ী):
//   domainProfit  = domainClientPaid - domainOurCost
//   totalPaid     = sum(installments.amount)
//   totalDue      = totalProjectAmount - totalPaid
//   Total Profit  = Website Collection - Expenses   (মাস ভিত্তিক; ডোমেইন/হোস্টিং লাভ আলাদা ট্যাবে)
// ===================================================================

import { Schema, model, Types } from 'mongoose';
import { z } from 'zod';
import express from 'express';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import AppError from '../../utils/AppError';
import { authMiddleware, authorizeRoles } from '../../middlewares/auth';
import validateRequest from '../../middlewares/validateRequest';
import { NotificationService } from '../notification/notification.module';
import { User } from '../user/user.model';
import AuthService from '../auth/auth.service';
import EmailService from '../email/email.service';
import { isEditor, editorProject, editorProjects, editorMonths, editorProjectBody } from '../editorAccess/editorAccess';

// ==================== INTERFACES ====================
export interface IInstallment {
    no: number;
    amount: number;
    date?: Date;
    note?: string;
    paid?: boolean; // false = planned/future (totalPaid এ গণনা হয় না); undefined/true = actual payment
}

// Money receipt / order confirmation — ক্লায়েন্টকে পাঠানো রিসিটের রেকর্ড
export interface IReceipt {
    receiptNo: string;
    sentAt: Date;
    message?: string;
    options?: {
        paymentConfirmation?: boolean;
        installments?: boolean;
        delivery?: boolean;
        due?: boolean;
        contact?: boolean;
        splitDomain?: boolean;
    };
    sentToEmail?: string;
    emailSent?: boolean;
}

// প্রজেক্টের মোট দাম (totalProjectAmount) বদলের ইতিহাস — "All Projects" শিটের Price hover এ দেখানো হয়
export interface IPriceChange {
    from: number;
    to: number;
    at: Date;
    note?: string;
}

export interface IProjectClient {
    _id?: Types.ObjectId;
    slNo?: number;
    projectId?: string; // EXP + YY + MM + serial (auto, যেমন EXP2607019)
    projectSerial?: number; // গ্লোবাল running serial (এক করে বাড়ে)
    // Dates
    messageDate?: Date;
    orderDate: Date;
    orderNumber?: string;
    // Client info (form থেকে আসে)
    clientName: string;
    companyBrand?: string;
    phone: string;
    email?: string;
    websiteType: string;
    // read এ dynamic: linked domain এর Type দেখে auto হয়
    // with_domain_hosting | with_domain | with_hosting | without_domain_hosting
    packageType: string;
    // ক্লায়েন্ট ব্রিফ (সব optional)
    desiredWebsiteName?: string; // কাঙ্ক্ষিত ওয়েবসাইটের নাম
    referenceWebsite?: string; // রেফারেন্স ওয়েবসাইট (link)
    similarToWebsite?: string; // আমাদের কোন ওয়েবসাইটের মতো
    projectDetails?: string; // বিস্তারিত ব্রিফ/description
    // ক্লায়েন্টের optional পেমেন্ট claim (form এর optional অংশ)
    paymentInfo?: {
        method?: string;
        senderNumber?: string;
        amount?: number;
        transactionId?: string;
        date?: string;
    };
    // Money (admin বসায়)
    domainClientPaid: number;
    domainOurCost: number;
    domainProfit: number; // auto
    totalProjectAmount: number;
    installmentCount?: number; // মোট কয়টা installment (optional)
    installments: IInstallment[];
    totalPaid: number; // auto
    totalDue: number; // auto
    duePercentage: number; // auto
    nextPayDate?: Date;
    // Progress
    status: 'request' | 'pending' | 'working' | 'done' | 'cancelled' | 'rejected';
    projectStartDate?: Date;
    projectDeliveryDate?: Date;
    workingDays: number; // auto
    deliveryWeekOfMonth: number; // auto
    adminNote?: string;
    // ---- "All Projects" শিট (admin dashboard) ----
    websiteUrl?: string; // লাইভ ওয়েবসাইটের লিংক (না থাকলে linked domain থেকে বানানো হয়)
    submittedBy?: string; // প্রজেক্টটা কে সাবমিট/ডেলিভারি করেছিল
    assignedEmployee?: string; // আমাদের কোন এমপ্লয়ির আন্ডারে ছিল
    priceHistory?: IPriceChange[]; // দাম বদলের ইতিহাস (কিস্তির ইতিহাস installments এ আছে)
    receipts?: IReceipt[]; // পাঠানো money receipt গুলোর history
    createdAt?: Date;
    updatedAt?: Date;
}

export interface IExpense {
    _id?: Types.ObjectId;
    slNo?: number;
    costDate: Date;
    reason: string;
    category?: string;
    amount: number;
    note?: string;
    createdAt?: Date;
    updatedAt?: Date;
}

// রিনিউয়ের ইতিহাস — প্রতিবার মেয়াদ বাড়ালে একটা এন্ট্রি (কবে, কতদিন, কত খরচ, কত দাম)
export interface IDomainRenewal {
    date: Date;
    fromExpiry?: Date; // রিনিউয়ের আগের মেয়াদ (শেষ রিনিউ মুছলে এটাই ফিরে আসে)
    toExpiry?: Date;
    months: number;
    buyPrice: number;
    sellPrice: number;
    note?: string;
}

// ক্লায়েন্টের কাছ থেকে পাওয়া পেমেন্টের খাতা (clientPaid = মোট পাওয়া)
export interface IDomainPayment {
    date: Date;
    amount: number;
    method?: string;
    note?: string;
    kind?: 'payment' | 'renewal';
}

// Domain / Hosting registry — কোন ডোমেইন, মালিক, কোন প্রজেক্টে যুক্ত, কেনা/বেচা/লাভ
export interface IDomain {
    _id?: Types.ObjectId;
    domainName: string;
    type?: 'domain' | 'hosting' | 'both'; // শুধু ডোমেইন / শুধু হোস্টিং / দুইটাই
    hostingGB?: number; // হোস্টিং থাকলে কত GB
    owner?: string;
    linkedProjectId?: string; // EXP... projectId
    linkedClientName?: string; // display এর জন্য
    // included = দাম প্রজেক্টের totalProjectAmount এর ভিতরে (sell টা installment এই আদায় হয়)
    // separate = ডোমেইন/হোস্টিং এর আলাদা পেমেন্ট (প্রজেক্টের টাকার বাইরে)
    billing?: 'included' | 'separate';
    fromProject?: boolean; // Confirm Order থেকে auto তৈরি — তাই auto মুছেও ফেলা যায়
    buyPrice: number; // combined (ডোমেইন+হোস্টিং একসাথে হলেও একটাই)
    sellPrice: number;
    clientPaid: number; // ক্লায়েন্ট ডোমেইন/হোস্টিং বাবদ কত দিয়েছে (বাকিটা domain due)
    profit: number; // auto = sell - buy
    provider?: string; // যেখান থেকে কেনা (namecheap ইত্যাদি)
    purchaseDate?: Date;
    expiryDate?: Date;
    note?: string;
    // ---- Domain & Hosting মেনুর ফিল্ড ----
    ownerPhone?: string;
    ownerEmail?: string;
    hostingPlan?: string; // হোস্টিং প্ল্যান / সার্ভারের নাম
    status?: 'active' | 'suspended' | 'cancelled';
    autoRenew?: boolean;
    cycleMonths?: number; // সাধারণত ১২
    renewalSellPrice?: number; // পরের রিনিউয়ে ক্লায়েন্টের কাছ থেকে নেওয়ার দাম
    renewalBuyPrice?: number; // পরের রিনিউয়ে আমাদের খরচ
    nextPaymentDate?: Date; // ক্লায়েন্টের পেমেন্ট দেওয়ার তারিখ (না থাকলে মেয়াদ শেষের তারিখ ধরা হয়)
    lastReminderAt?: Date;
    renewals?: IDomainRenewal[];
    payments?: IDomainPayment[];
    createdAt?: Date;
    updatedAt?: Date;
}

// ==================== HELPERS ====================
// সব derived field এক জায়গায় হিসাব হয় (edit করলেও ঠিক থাকে)
const recompute = (doc: any): void => {
    doc.domainProfit = (doc.domainClientPaid || 0) - (doc.domainOurCost || 0);

    // paid === false হলে planned/future — totalPaid এ ধরা হয় না। legacy (undefined) ও true গণনা হয়।
    const paid = (doc.installments || []).reduce(
        (sum: number, i: any) => sum + (i.paid === false ? 0 : (i.amount || 0)),
        0
    );
    doc.totalPaid = paid;
    doc.totalDue = Math.max(0, (doc.totalProjectAmount || 0) - paid);
    doc.duePercentage =
        doc.totalProjectAmount > 0 ? Math.round((doc.totalDue / doc.totalProjectAmount) * 100) : 0;

    if (doc.projectStartDate && doc.projectDeliveryDate) {
        const ms =
            new Date(doc.projectDeliveryDate).getTime() - new Date(doc.projectStartDate).getTime();
        doc.workingDays = Math.max(0, Math.round(ms / 86400000));
    }
    if (doc.projectDeliveryDate) {
        doc.deliveryWeekOfMonth = Math.ceil(new Date(doc.projectDeliveryDate).getDate() / 7);
    }
};

// ==================== MODELS (existing collections) ====================
const installmentSchema = new Schema<IInstallment>(
    {
        no: { type: Number, required: true },
        amount: { type: Number, default: 0 },
        date: { type: Date },
        note: { type: String },
        paid: { type: Boolean },
    },
    { _id: false }
);

const priceChangeSchema = new Schema<IPriceChange>(
    {
        from: { type: Number, default: 0 },
        to: { type: Number, default: 0 },
        at: { type: Date, default: Date.now },
        note: { type: String },
    },
    { _id: false }
);

const projectClientSchema = new Schema<IProjectClient>(
    {
        slNo: { type: Number },
        projectId: { type: String, index: true },
        projectSerial: { type: Number },
        messageDate: { type: Date },
        orderDate: { type: Date, default: Date.now, index: true },
        orderNumber: { type: String },
        clientName: { type: String, required: true, trim: true },
        companyBrand: { type: String, trim: true },
        phone: { type: String, required: true, trim: true },
        email: { type: String, trim: true, lowercase: true },
        websiteType: { type: String, required: true, trim: true },
        packageType: { type: String, default: 'without_domain_hosting' },
        desiredWebsiteName: { type: String, trim: true },
        referenceWebsite: { type: String, trim: true },
        similarToWebsite: { type: String, trim: true },
        projectDetails: { type: String },
        paymentInfo: {
            method: { type: String },
            senderNumber: { type: String },
            amount: { type: Number },
            transactionId: { type: String },
            date: { type: String },
        },
        domainClientPaid: { type: Number, default: 0 },
        domainOurCost: { type: Number, default: 0 },
        domainProfit: { type: Number, default: 0 },
        totalProjectAmount: { type: Number, default: 0 },
        installmentCount: { type: Number },
        installments: { type: [installmentSchema], default: [] },
        totalPaid: { type: Number, default: 0 },
        totalDue: { type: Number, default: 0 },
        duePercentage: { type: Number, default: 0 },
        nextPayDate: { type: Date },
        status: {
            type: String,
            enum: ['request', 'pending', 'working', 'done', 'cancelled', 'rejected'],
            default: 'pending',
            index: true,
        },
        projectStartDate: { type: Date },
        projectDeliveryDate: { type: Date },
        workingDays: { type: Number, default: 0 },
        deliveryWeekOfMonth: { type: Number, default: 0 },
        adminNote: { type: String },
        websiteUrl: { type: String, trim: true },
        submittedBy: { type: String, trim: true },
        assignedEmployee: { type: String, trim: true },
        priceHistory: { type: [priceChangeSchema], default: [] },
        receipts: [
            {
                receiptNo: { type: String },
                sentAt: { type: Date },
                message: { type: String },
                options: {
                    paymentConfirmation: { type: Boolean },
                    installments: { type: Boolean },
                    delivery: { type: Boolean },
                    due: { type: Boolean },
                    contact: { type: Boolean },
                    splitDomain: { type: Boolean }, // ওয়েবসাইট ও ডোমেইনের টাকা আলাদা দেখানো হয়েছিল কি না
                },
                sentToEmail: { type: String },
                emailSent: { type: Boolean },
            },
        ],
    },
    { timestamps: true }
);

projectClientSchema.pre('save', function (next) {
    recompute(this);
    next();
});

// 3rd arg = existing collection name (কোনো নতুন collection তৈরি হবে না)
export const ProjectClient = model<IProjectClient>('ProjectClient', projectClientSchema, 'projectclients');

const expenseSchema = new Schema<IExpense>(
    {
        slNo: { type: Number },
        costDate: { type: Date, default: Date.now, index: true },
        reason: { type: String, required: true, trim: true },
        category: { type: String, trim: true },
        amount: { type: Number, required: true },
        note: { type: String },
    },
    { timestamps: true }
);

export const Expense = model<IExpense>('Expense', expenseSchema, 'expenses');

const domainRenewalSchema = new Schema<IDomainRenewal>(
    {
        date: { type: Date, default: Date.now },
        fromExpiry: { type: Date },
        toExpiry: { type: Date },
        months: { type: Number, default: 12 },
        buyPrice: { type: Number, default: 0 },
        sellPrice: { type: Number, default: 0 },
        note: { type: String },
    },
    { _id: true }
);
const domainPaymentSchema = new Schema<IDomainPayment>(
    {
        date: { type: Date, default: Date.now },
        amount: { type: Number, default: 0 },
        method: { type: String },
        note: { type: String },
        kind: { type: String, enum: ['payment', 'renewal'], default: 'payment' },
    },
    { _id: true }
);

// Domain model — নিজস্ব 'domains' collection (course collections ডিলিট করায় slot খালি হয়েছে)
const domainSchema = new Schema<IDomain>(
    {
        domainName: { type: String, required: true, trim: true },
        type: { type: String, enum: ['domain', 'hosting', 'both'], default: 'domain' },
        hostingGB: { type: Number },
        owner: { type: String, trim: true },
        linkedProjectId: { type: String, trim: true },
        linkedClientName: { type: String, trim: true },
        // পুরনো রেকর্ডে billing নেই — default 'separate' ধরায় আগের হিসাব অপরিবর্তিত থাকে
        billing: { type: String, enum: ['included', 'separate'], default: 'separate' },
        fromProject: { type: Boolean, default: false },
        buyPrice: { type: Number, default: 0 },
        sellPrice: { type: Number, default: 0 },
        clientPaid: { type: Number, default: 0 },
        profit: { type: Number, default: 0 },
        provider: { type: String, trim: true },
        purchaseDate: { type: Date },
        expiryDate: { type: Date },
        note: { type: String },
        ownerPhone: { type: String, trim: true },
        ownerEmail: { type: String, trim: true, lowercase: true },
        hostingPlan: { type: String, trim: true },
        status: { type: String, enum: ['active', 'suspended', 'cancelled'], default: 'active' },
        autoRenew: { type: Boolean, default: false },
        cycleMonths: { type: Number, default: 12 },
        renewalSellPrice: { type: Number },
        renewalBuyPrice: { type: Number },
        nextPaymentDate: { type: Date },
        lastReminderAt: { type: Date },
        renewals: { type: [domainRenewalSchema], default: [] },
        payments: { type: [domainPaymentSchema], default: [] },
    },
    { timestamps: true }
);
domainSchema.pre('save', function (next) {
    this.profit = (this.sellPrice || 0) - (this.buyPrice || 0);
    next();
});
export const Domain = model<IDomain>('Domain', domainSchema, 'domains');

// একটা domain রেকর্ড মাসের মোট লাভে কতটা যোগ করে।
// included → sell টা প্রজেক্টের totalProjectAmount এর ভিতরে, আর project এর collection
//   থেকে clientPaid টা বাদ দিয়ে website collection হিসাব হয় — তাই এখানে clientPaid ধরা হয়।
// separate → টাকাটা প্রজেক্টের বাইরে, পুরো sell ধরা হয় (পুরনো আচরণ অপরিবর্তিত)।
export const domainRevenueImpact = (d: any): number =>
    (d?.billing === 'included' ? d?.clientPaid || 0 : d?.sellPrice || 0) - (d?.buyPrice || 0);

// প্রজেক্টের সাথে যুক্ত domain গুলো থেকে included অংশ আলাদা করে
// website-only টাকার হিসাব (Tracker এ এইটাই দেখানো হয়)
export const splitProjectMoney = (project: any, linked: any[] = []) => {
    const included = linked.filter((d) => d.billing === 'included');
    const domainSell = included.reduce((s, d) => s + (d.sellPrice || 0), 0);
    const domainPaid = included.reduce((s, d) => s + (d.clientPaid || 0), 0);

    const websiteAmount = Math.max(0, (project.totalProjectAmount || 0) - domainSell);
    const websitePaid = Math.max(0, (project.totalPaid || 0) - domainPaid);
    const websiteDue = Math.max(0, websiteAmount - websitePaid);

    return {
        domainSellIncluded: domainSell,
        domainPaidIncluded: domainPaid,
        domainDueIncluded: Math.max(0, domainSell - domainPaid),
        websiteAmount,
        websitePaid,
        websiteDue,
        websiteDuePercentage: websiteAmount > 0 ? Math.round((websiteDue / websiteAmount) * 100) : 0,
    };
};

// ==================== VALIDATION ====================
// Public client form — ক্লায়েন্ট যেটুকু fill করবে
export const clientRequestValidation = z.object({
    body: z.object({
        clientName: z.string().min(2, 'Name is required'),
        companyBrand: z.string().optional(),
        phone: z.string().min(6, 'Phone is required'),
        email: z.string().email().optional().or(z.literal('')),
        websiteType: z.string().min(2, 'Website type is required'),
        packageType: z.string().optional(),
        desiredWebsiteName: z.string().optional(),
        referenceWebsite: z.string().optional(),
        similarToWebsite: z.string().optional(),
        projectDetails: z.string().optional(),
        paymentInfo: z
            .object({
                method: z.string().optional(),
                senderNumber: z.string().optional(),
                amount: z.number().optional(),
                transactionId: z.string().optional(),
                date: z.string().optional(),
            })
            .optional(),
    }),
});

// ==================== SERVICE ====================
const monthExpr = { $dateToString: { format: '%Y-%m', date: '$orderDate' } };
// cancelled সহ সবই হিসাবে ধরা হয় — cancel করলেও টাকা রিফান্ড না করলে collection এ থাকে।
// রিফান্ড করলে refund installment (negative) দিয়ে totalPaid নিজেই কমে যাবে।
const ACTIVE = { $nin: ['request', 'rejected'] };

const nextSlNo = async (): Promise<number> => {
    const last = await ProjectClient.findOne().sort({ slNo: -1 }).select('slNo');
    return (last?.slNo || 0) + 1;
};

// ==================== ORDER NUMBER (Project ID) ====================
// ফরম্যাট: EXP + YY + MM + serial — যেমন EXP2608043
// নিয়ম: নম্বর বসে কেবল approve/confirm করার মুহূর্তে, আর সেটা হয়
//       "ডাটাবেজে এখন যত নম্বর আছে তার সবচেয়ে বড়টা + ১"।
//       তাই একসাথে ৫টা request এলেও যেটা আগে approve হবে সেটাই আগের নম্বরটা পাবে।

const makeProjectId = (serial: number, date: Date): string => {
    const yy = String(date.getFullYear()).slice(-2);
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    return `EXP${yy}${mm}${String(serial).padStart(3, '0')}`;
};

// projectId স্ট্রিং থেকে সিরিয়াল নম্বরটা বের করে আনে — "EXP2608042" → 42
// সংখ্যার প্রথম ৪ ডিজিট YYMM, বাকিটাই serial। প্রিফিক্স যা-ই হোক (EXP/EWP/হাতে লেখা) কাজ করে।
const serialFromProjectId = (projectId?: string | null): number => {
    const digits = String(projectId || '').replace(/\D/g, '');
    if (digits.length < 5) return 0; // YYMM + অন্তত ১ ডিজিট serial না থাকলে ধরা যাবে না
    return Number(digits.slice(4)) || 0;
};

// পরের নম্বর = ডাটাবেজের সবচেয়ে বড় নম্বর + ১।
// projectId-ই মূল সত্য — admin হাতে নম্বর এডিট করলেও সেটা হিসাবে ধরা হয়
// (আগে শুধু projectSerial ফিল্ড দেখা হতো, হাতে এডিট করলে সেটা পিছিয়ে থাকত → duplicate ID আসত)।
// status দিয়ে ফিল্টার করা হয় না — rejected/cancelled অর্ডারের নম্বরও "দখল" হিসেবেই থাকে,
// তাই একই নম্বর দুজন ক্লায়েন্ট কখনো পাবে না।
const nextProjectSerial = async (): Promise<number> => {
    const rows = await ProjectClient.find({
        $or: [{ projectId: { $nin: [null, ''] } }, { projectSerial: { $gt: 0 } }],
    })
        .select('projectId projectSerial')
        .lean();

    let max = 0;
    for (const r of rows as { projectId?: string; projectSerial?: number }[]) {
        max = Math.max(max, serialFromProjectId(r.projectId), Number(r.projectSerial) || 0);
    }
    return max + 1;
};

// নম্বরটা "দখল" করে। দুটো approve প্রায় একসাথে হলে যদি ID আগেই নেওয়া হয়ে থাকে,
// পরেরটা নিয়ে আবার চেষ্টা করে — তাই duplicate ID তৈরি হয় না।
const claimProjectId = async (date: Date): Promise<{ projectSerial: number; projectId: string }> => {
    let serial = await nextProjectSerial();
    for (let i = 0; i < 25; i++) {
        const projectId = makeProjectId(serial, date);
        if (!(await ProjectClient.exists({ projectId }))) return { projectSerial: serial, projectId };
        serial += 1;
    }
    throw new AppError(500, 'অর্ডার নম্বর তৈরি করা যায়নি, আবার চেষ্টা করুন');
};

// যে request এখনো approve হয়নি তাতে নম্বর বসে না — তাই reject/delete হওয়া request
// কোনো নম্বর নষ্ট করে না। একবার approve হয়ে নম্বর বসে গেলে সেটা আর মুছে যায় না
// (পরে reject করলেও), নইলে ওই নম্বর আরেকজন পেয়ে যেত।
const ensureProjectId = async (doc: any): Promise<void> => {
    if (doc.status === 'request' || (doc.status === 'rejected' && !doc.projectId)) {
        doc.projectId = undefined;
        doc.projectSerial = undefined;
        return;
    }

    const current = String(doc.projectId || '').trim();
    if (!current) {
        // approve/confirm এর মুহূর্ত — এখানেই নম্বর তৈরি হয়
        const claimed = await claimProjectId(doc.orderDate || new Date());
        doc.projectSerial = claimed.projectSerial;
        doc.projectId = claimed.projectId;
        return;
    }

    // admin হাতে নম্বর লিখলে সেটাই রাখি, তবে projectSerial-ও মিলিয়ে দিই —
    // নাহলে পরের auto নম্বর পিছিয়ে গিয়ে আবার ভুল আসবে।
    doc.projectId = current;
    doc.projectSerial = serialFromProjectId(current) || doc.projectSerial;
};

const ProjectTrackerService = {
    // ---------- Client side ----------
    // অর্ডার রিকোয়েস্ট তৈরি + (email থাকলে) অটো user account বানানো ও auto-login token ফেরত
    async createRequest(payload: any): Promise<{ doc: IProjectClient; account: any }> {
        const orderDate = new Date();
        // request এ EXP নম্বর দেওয়া হয় না — confirm হলে তখন বসবে।
        // তাই reject/delete হওয়া request কোনো নম্বর নষ্ট করে না।
        const doc = await ProjectClient.create({
            ...payload,
            projectId: undefined,
            projectSerial: undefined,
            email: payload.email || undefined,
            orderDate,
            status: 'request',
            slNo: await nextSlNo(),
        });

        try {
            await NotificationService.createNotification({
                forAdmin: true,
                title: 'New Project Order Request',
                message: `${payload.clientName} (${payload.phone}) — ${payload.websiteType}`,
                type: 'order',
            });
        } catch (err) {
            console.error('Notification error:', err);
        }

        // ---- Auto user account (email + phone) ----
        // email দিলে account বানাই; default password = phone number (ক্লায়েন্ট সহজে লগইন করতে পারে)
        let account: any = { created: false };
        if (payload.email) {
            try {
                const email = payload.email.toLowerCase().trim();
                const existing = await User.findOne({ email });
                if (existing) {
                    // আগে থেকেই account আছে — নতুন করে বানাবো না, শুধু auto-login token দিই
                    const tokens = AuthService.generateTokens({
                        userId: existing._id!.toString(),
                        email: existing.email,
                        role: existing.role,
                    });
                    account = {
                        created: false,
                        alreadyExists: true,
                        accessToken: tokens.accessToken,
                        user: {
                            _id: existing._id!.toString(),
                            email: existing.email,
                            firstName: existing.firstName,
                            lastName: existing.lastName,
                            phone: existing.phone,
                            role: existing.role,
                        },
                    };
                } else {
                    const parts = String(payload.clientName || 'Client').trim().split(/\s+/);
                    const firstName = parts[0] || 'Client';
                    const lastName = parts.slice(1).join(' ') || '.';
                    const newUser = await User.create({
                        email,
                        phone: payload.phone,
                        firstName,
                        lastName,
                        password: payload.phone, // default password = phone (pre-save hook এ hash হবে)
                        role: 'student',
                        status: 'active',
                        isEmailVerified: false,
                    });
                    const tokens = AuthService.generateTokens({
                        userId: newUser._id!.toString(),
                        email: newUser.email,
                        role: newUser.role,
                    });
                    account = {
                        created: true,
                        accessToken: tokens.accessToken,
                        user: {
                            _id: newUser._id!.toString(),
                            email: newUser.email,
                            firstName: newUser.firstName,
                            lastName: newUser.lastName,
                            phone: newUser.phone,
                            role: newUser.role,
                        },
                    };
                }
            } catch (err) {
                console.error('Auto-account creation error:', err);
                account = { created: false, error: true };
            }
        }

        return { doc, account };
    },

    // ---------- Requests inbox ----------
    async getRequests() {
        return ProjectClient.find({ status: 'request' }).sort({ createdAt: -1 });
    },

    async setRequestStatus(id: string, approve: boolean) {
        const doc = await ProjectClient.findById(id);
        if (!doc) throw new AppError(404, 'Request not found');
        doc.status = approve ? 'pending' : 'rejected';
        await ensureProjectId(doc); // approve হলে EXP নম্বর বসে, reject হলে মুছে যায়
        await doc.save();
        return doc;
    },

    // Confirm একটি request — Total Payment বাধ্যতামূলক।
    // দুইটি আলাদা confirmation: paymentConfirmed (paid amount রেকর্ড হয়) + orderConfirmed (tracker এ ঢোকে)।
    async confirmRequest(id: string, data: any) {
        const doc = await ProjectClient.findById(id);
        if (!doc) throw new AppError(404, 'Request not found');

        const total = Number(data.totalProjectAmount);
        if (!total || total <= 0) {
            throw new AppError(400, 'অর্ডার কনফার্ম করতে Total Payment (অর্ডার অ্যামাউন্ট) দেওয়া বাধ্যতামূলক');
        }
        const priceBefore = doc.totalProjectAmount || 0;
        doc.totalProjectAmount = total;
        if (total !== priceBefore) {
            doc.priceHistory = [
                ...(doc.priceHistory || []),
                { from: priceBefore, to: total, at: new Date(), note: 'Order confirmed' },
            ];
        }

        // Optional — না দিলেও সমস্যা নেই
        if (data.projectDeliveryDate) doc.projectDeliveryDate = new Date(data.projectDeliveryDate);
        if (data.nextPayDate) doc.nextPayDate = new Date(data.nextPayDate);
        if (data.installmentCount) doc.installmentCount = Number(data.installmentCount);

        // ---- Payment Confirmation ---- paid amount কে advance installment হিসেবে রেকর্ড
        if (data.paymentConfirmed) {
            const paid = Number(data.paidAmount) || 0;
            if (paid > 0) {
                doc.installments = [
                    { no: 1, amount: paid, date: new Date(), note: 'Advance (payment confirmed)' },
                ];
            }
        }

        // ---- Order Confirmation ---- request → active (tracker এ চলে যায়)
        if (data.orderConfirmed) {
            doc.status = 'pending';
            await ensureProjectId(doc); // confirm হলেই EXP নম্বর তৈরি হয়
        }

        await doc.save(); // pre-save hook: totalPaid / totalDue / duePercentage auto হিসাব
        return doc;
    },

    // ---------- Projects ----------
    // packageType অনুযায়ী Domain/Hosting registry sync করে।
    // without_domain_hosting → এই project থেকে auto তৈরি রেকর্ড মুছে যায়
    // (হাতে যোগ করা রেকর্ডে হাত পড়ে না — শুধু fromProject: true গুলো)।
    async syncProjectDomain(project: any, dh: any) {
        const projectId = project?.projectId;
        if (!projectId) return;

        const pkg = project.packageType || 'without_domain_hosting';
        if (pkg === 'without_domain_hosting') {
            await Domain.deleteMany({ linkedProjectId: projectId, fromProject: true });
            return;
        }

        const type = pkg === 'with_domain_hosting' ? 'both' : pkg === 'with_hosting' ? 'hosting' : 'domain';
        const d = dh || {};
        const fields: any = {
            domainName: d.domainName || project.desiredWebsiteName || project.clientName,
            type,
            hostingGB: d.hostingGB ? Number(d.hostingGB) : undefined,
            owner: d.owner || project.clientName,
            linkedProjectId: projectId,
            linkedClientName: `${project.clientName}${project.companyBrand ? ` (${project.companyBrand})` : ''}`,
            fromProject: true,
            // money / billing are written only when the form actually sent them — an editor's form has none,
            // so saving a project as an editor can never reset a price to 0
            ...(d.billing !== undefined ? { billing: d.billing === 'included' ? 'included' : 'separate' } : {}),
            ...(d.buyPrice !== undefined ? { buyPrice: Number(d.buyPrice) || 0 } : {}),
            ...(d.sellPrice !== undefined ? { sellPrice: Number(d.sellPrice) || 0 } : {}),
            ...(d.clientPaid !== undefined ? { clientPaid: Number(d.clientPaid) || 0 } : {}),
            provider: d.provider || undefined,
            purchaseDate: d.purchaseDate ? new Date(d.purchaseDate) : project.orderDate || new Date(),
            expiryDate: d.expiryDate ? new Date(d.expiryDate) : undefined,
            note: d.note || undefined,
        };

        // একই project এ বারবার confirm/edit করলে যেন duplicate না হয়।
        // Domain & Hosting মেনু থেকে হাতে যোগ করা রেকর্ড থাকলে সেটাই আপডেট হয় (নতুন কপি তৈরি হয় না),
        // আর সেই রেকর্ডের "প্রজেক্ট থেকে auto" চিহ্ন বদলায় না।
        let existing: any = await Domain.findOne({ linkedProjectId: projectId, fromProject: true });
        if (!existing) {
            existing = await Domain.findOne({ linkedProjectId: projectId });
            if (existing) delete fields.fromProject;
        }
        if (existing) {
            // ফর্মে মেয়াদ ফাঁকা থাকলে রিনিউ করা মেয়াদ মুছে ফেলা হবে না
            if (fields.expiryDate === undefined) delete fields.expiryDate;
            Object.assign(existing, fields);
            await existing.save(); // pre-save: profit auto
            return existing;
        }
        // a new record with no expiry gets 1 year after the purchase (order) date, so renewals can track it
        if (!fields.expiryDate && fields.purchaseDate) {
            const exp = new Date(fields.purchaseDate);
            exp.setFullYear(exp.getFullYear() + 1);
            fields.expiryDate = exp;
        }
        return Domain.create(fields);
    },

    async createProject(payload: any) {
        const { domainHosting, ...rest } = payload;
        const orderDate = payload.orderDate ? new Date(payload.orderDate) : new Date();
        const explicitId = (rest.projectId || '').trim();
        const initialPrice = Number(rest.totalProjectAmount) || 0;
        const doc = await ProjectClient.create({
            ...rest,
            ...(initialPrice > 0
                ? { priceHistory: [{ from: 0, to: initialPrice, at: orderDate, note: 'Initial price' }] }
                : {}),
            orderDate,
            status: payload.status && payload.status !== 'request' ? payload.status : 'pending',
            slNo: await nextSlNo(),
            // admin নম্বর দিলে সেটাই (projectSerial-ও সেই নম্বর থেকেই বসে, নইলে পরেরটা ভুল আসবে);
            // নাহলে ডাটাবেজের সবচেয়ে বড় নম্বর থেকে এক বাড়িয়ে auto
            ...(explicitId
                ? { projectId: explicitId, projectSerial: serialFromProjectId(explicitId) || undefined }
                : await claimProjectId(orderDate)),
        });
        await this.syncProjectDomain(doc, domainHosting);
        return doc;
    },

    async getProjects(month?: string, status?: string) {
        const query: any = { status: ACTIVE };
        if (status) query.status = status;
        let projects: any[] = await ProjectClient.find(query).sort({ orderDate: 1, slNo: 1 }).lean();
        if (month) {
            projects = projects.filter(
                (p) => p.orderDate && new Date(p.orderDate).toISOString().slice(0, 7) === month
            );
        }

        // Dynamic Domain/Hosting — registry থেকে linked domain দেখে packageType নির্ধারণ
        const domains = await Domain.find().lean();
        const byProject: Record<string, any[]> = {};
        domains.forEach((d: any) => {
            if (d.linkedProjectId) (byProject[d.linkedProjectId] = byProject[d.linkedProjectId] || []).push(d);
        });
        projects = projects.map((p) => {
            const linked = byProject[p.projectId] || [];
            const has = linked.length > 0;
            // linked domain এর Type (domain / hosting / both) দেখে packageType — ৩ রকম হতে পারে
            const hasDomain = linked.some((d) => (d.type || 'both') === 'domain' || (d.type || 'both') === 'both');
            const hasHosting = linked.some((d) => (d.type || 'both') === 'hosting' || (d.type || 'both') === 'both');
            const packageType = hasDomain && hasHosting
                ? 'with_domain_hosting'
                : hasDomain
                    ? 'with_domain'
                    : hasHosting
                        ? 'with_hosting'
                        : 'without_domain_hosting';
            return {
                ...p,
                linkedDomains: linked,
                hasDomainHosting: has,
                packageType, // dynamic
                domainBuy: linked.reduce((s, d) => s + (d.buyPrice || 0), 0),
                domainSell: linked.reduce((s, d) => s + (d.sellPrice || 0), 0),
                domainProfitLinked: linked.reduce((s, d) => s + (d.profit || 0), 0),
                // Tracker এ Total/Paid/Due — ডোমেইনের অংশ বাদ দিয়ে শুধু ওয়েবসাইটের টাকা
                ...splitProjectMoney(p, linked),
            };
        });
        return projects;
    },

    async updateProject(id: string, payload: any) {
        const doc = await ProjectClient.findById(id);
        if (!doc) throw new AppError(404, 'Project not found');
        // domainHosting schema field নয় — Domain registry তে আলাদা করে sync হয়
        const { domainHosting, ...rest } = payload;
        const priceBefore = doc.totalProjectAmount || 0;
        Object.assign(doc, rest);
        // দাম বদলালে ইতিহাসে যোগ হয় (From → To, কবে)
        if (rest.totalProjectAmount !== undefined && (doc.totalProjectAmount || 0) !== priceBefore) {
            doc.priceHistory = [
                ...(doc.priceHistory || []),
                { from: priceBefore, to: doc.totalProjectAmount || 0, at: new Date() },
            ];
        }
        // request → active (confirm) হলে EXP নম্বর বসে; active এ নম্বর মুছলে আবার তৈরি হয়।
        // sync এর আগে করা হয় যাতে নতুন projectId নিয়ে domain link হয়।
        await ensureProjectId(doc);
        await doc.save(); // pre-save hook এ সব auto হিসাব
        if (payload.packageType !== undefined || domainHosting) {
            await this.syncProjectDomain(doc, domainHosting);
        }
        return doc;
    },

    // "All Projects" শিটে টেবিলের ভিতর থেকেই লেখা তিনটা ঘর (লিংক / কে সাবমিট করেছে / কোন এমপ্লয়ির আন্ডারে)।
    // পুরো save() চালানো হয় না (validation / হিসাব / নম্বর / domain sync কিছু না) — শুধু এই ফিল্ডগুলো $set হয়,
    // তাই পুরনো অসম্পূর্ণ রেকর্ডেও নিরাপদ।
    async updateSheetFields(id: string, payload: any) {
        const allowed = ['websiteUrl', 'submittedBy', 'assignedEmployee'] as const;
        const set: Record<string, string> = {};
        for (const key of allowed) {
            if (payload?.[key] !== undefined) set[key] = String(payload[key] ?? '').trim().slice(0, 300);
        }
        if (!Object.keys(set).length) throw new AppError(400, 'কিছু বদলানোর নেই');
        const doc = await ProjectClient.findByIdAndUpdate(id, { $set: set }, { new: true, runValidators: false })
            .select('_id websiteUrl submittedBy assignedEmployee')
            .lean();
        if (!doc) throw new AppError(404, 'Project not found');
        return doc;
    },

    async deleteProject(id: string) {
        const doc = await ProjectClient.findByIdAndDelete(id);
        if (!doc) throw new AppError(404, 'Project not found');
        return doc;
    },

    // ---------- Money Receipt / Order Confirmation ----------
    async sendReceipt(id: string, payload: any) {
        const doc = await ProjectClient.findById(id);
        if (!doc) throw new AppError(404, 'Project not found');

        const receiptNo = `EWR-${Date.now().toString(36).toUpperCase().slice(-7)}`;
        const receipt: IReceipt = {
            receiptNo,
            sentAt: new Date(),
            message: payload.message,
            options: payload.options || {},
            sentToEmail: doc.email,
            emailSent: false,
        };

        // Email পাঠানোর চেষ্টা (SMTP configured না থাকলে graceful fail)
        if (payload.sendEmail && doc.email) {
            try {
                receipt.emailSent = await EmailService.sendMoneyReceiptEmail(doc.email, {
                    receiptNo,
                    project: doc,
                    options: payload.options || {},
                    message: payload.message,
                });
            } catch (err) {
                console.error('Receipt email error:', err);
                receipt.emailSent = false;
            }
        }

        doc.receipts = [...(doc.receipts || []), receipt];
        await doc.save();

        // ইউজার account থাকলে notification
        try {
            const user = await User.findOne({ email: (doc.email || '').toLowerCase() });
            if (user) {
                await NotificationService.createNotification({
                    forUser: user._id as Types.ObjectId,
                    forAdmin: false,
                    title: 'Money Receipt',
                    message: `আপনার অর্ডার (${doc.websiteType}) এর মানি রিসিট #${receiptNo} তৈরি হয়েছে।`,
                    type: 'order',
                });
            }
        } catch (err) {
            console.error('Receipt notification error:', err);
        }

        return { receipt, emailSent: receipt.emailSent };
    },

    // ইউজার ড্যাশবোর্ডের জন্য — নিজের email এর সব receipt সহ প্রজেক্ট
    async getMyReceipts(email: string) {
        if (!email) return [];
        const projects = await ProjectClient.find({
            email: email.toLowerCase(),
            'receipts.0': { $exists: true },
        }).sort({ updatedAt: -1 });
        return projects;
    },

    // ---------- Monthly folders ----------
    async getMonths() {
        // ডোমেইনের অংশ বাদ দিয়ে শুধু ওয়েবসাইটের টাকা (getSummary এর সাথে একই হিসাব)
        const allProjects = await this.getProjects();
        const monthBucket = new Map<string, any>();
        allProjects.forEach((x: any) => {
            if (!x.orderDate) return;
            const key = new Date(x.orderDate).toISOString().slice(0, 7);
            const b = monthBucket.get(key) || { _id: key, projectCount: 0, totalValue: 0, totalPaid: 0, totalDue: 0 };
            b.projectCount += 1;
            b.totalValue += x.websiteAmount ?? x.totalProjectAmount ?? 0;
            b.totalPaid += x.websitePaid ?? x.totalPaid ?? 0;
            b.totalDue += x.websiteDue ?? x.totalDue ?? 0;
            monthBucket.set(key, b);
        });
        const projectMonths = Array.from(monthBucket.values());

        const expenseMonths = await Expense.aggregate([
            { $match: { costDate: { $ne: null } } },
            {
                $group: {
                    _id: { $dateToString: { format: '%Y-%m', date: '$costDate' } },
                    totalExpenses: { $sum: '$amount' },
                },
            },
        ]);
        const expenseMap = new Map(expenseMonths.map((e) => [e._id, e.totalExpenses]));

        const seen = new Set(projectMonths.map((m) => m._id));
        const extra = expenseMonths
            .filter((e) => !seen.has(e._id))
            .map((e) => ({ _id: e._id, projectCount: 0, totalValue: 0, totalPaid: 0, totalDue: 0 }));

        return [...projectMonths, ...extra]
            .map((m) => ({
                monthKey: m._id,
                projectCount: m.projectCount,
                totalValue: m.totalValue,
                totalPaid: m.totalPaid,
                totalDue: m.totalDue,
                totalExpenses: expenseMap.get(m._id) || 0,
                // Total Profit = ওয়েবসাইটের Collection - Expenses (ডোমেইন/হোস্টিং আলাদা ট্যাবে)
                totalProfit: (m.totalPaid || 0) - (expenseMap.get(m._id) || 0),
            }))
            .sort((a, b) => b.monthKey.localeCompare(a.monthKey));
    },

    // Google Sheet এর উপরের summary block (cancelled সহ — রিফান্ড না করলে টাকা থাকে)
    async getSummary(month?: string) {
        const projects = await this.getProjects(month);
        // ডোমেইনের অংশ বাদ দিয়ে — ওটা Domain registry তে আলাদা করে হিসাব হয়
        const p = projects.reduce(
            (acc, x: any) => {
                acc.totalProjectValue += x.websiteAmount ?? x.totalProjectAmount ?? 0;
                acc.totalCollection += x.websitePaid ?? x.totalPaid ?? 0;
                acc.totalDue += x.websiteDue ?? x.totalDue ?? 0;
                return acc;
            },
            { totalProjectValue: 0, totalCollection: 0, totalDue: 0 }
        );

        const allExpenses = await Expense.find();
        const monthExpenses = month
            ? allExpenses.filter(
                  (e) => e.costDate && new Date(e.costDate).toISOString().slice(0, 7) === month
              )
            : allExpenses;
        const totalExpenses = monthExpenses.reduce((s, e) => s + (e.amount || 0), 0);

        // Total Profit = ওয়েবসাইট থেকে যা কালেকশন হয়েছে (ডিউ আগেই বাদ) - Expenses
        // ডোমেইন/হোস্টিং এখানে নেই — ওটার লাভ Domain/Hosting ট্যাবে আলাদা দেখা যায়
        const websiteProfit = p.totalCollection - totalExpenses;

        return {
            month: month || 'all',
            projectCount: projects.length,
            ...p,
            totalExpenses,
            websiteProfit,
            totalProfit: websiteProfit,
            pendingRequests: await ProjectClient.countDocuments({ status: 'request' }),
        };
    },

    // মাসের প্রতিদিনের orders (orderDate অনুযায়ী) + collection (paid installment date অনুযায়ী)
    async getDailyStats(month: string) {
        const projects = await this.getProjects(month);
        const [y, m] = month.split('-').map(Number);
        const days = new Date(y, m, 0).getDate();
        const orders = new Array(days + 1).fill(0);
        const collection = new Array(days + 1).fill(0);

        projects.forEach((p: any) => {
            if (p.orderDate) {
                const d = new Date(p.orderDate);
                if (d.getFullYear() === y && d.getMonth() + 1 === m) orders[d.getDate()]++;
            }
            (p.installments || []).forEach((i: any) => {
                if (i.paid !== false && i.date) {
                    const d = new Date(i.date);
                    if (d.getFullYear() === y && d.getMonth() + 1 === m) collection[d.getDate()] += i.amount || 0;
                }
            });
        });

        const result = [];
        for (let day = 1; day <= days; day++) {
            result.push({ day: String(day).padStart(2, '0'), orders: orders[day], collection: collection[day] });
        }
        return result;
    },

    // ---------- Expenses ----------
    async getExpenses(month?: string) {
        let expenses = await Expense.find().sort({ costDate: -1 });
        if (month) {
            expenses = expenses.filter(
                (e) => e.costDate && new Date(e.costDate).toISOString().slice(0, 7) === month
            );
        }
        return expenses;
    },

    async createExpense(payload: any) {
        const last = await Expense.findOne().sort({ slNo: -1 }).select('slNo');
        return Expense.create({
            ...payload,
            costDate: payload.costDate ? new Date(payload.costDate) : new Date(),
            slNo: (last?.slNo || 0) + 1,
        });
    },

    async updateExpense(id: string, payload: any) {
        const doc = await Expense.findById(id);
        if (!doc) throw new AppError(404, 'Expense not found');
        Object.assign(doc, payload);
        if (payload.costDate) doc.costDate = new Date(payload.costDate);
        await doc.save();
        return doc;
    },

    async deleteExpense(id: string) {
        const doc = await Expense.findByIdAndDelete(id);
        if (!doc) throw new AppError(404, 'Expense not found');
        return doc;
    },

    // ---------- Domain / Hosting (মাসভিত্তিক — purchaseDate অনুযায়ী) ----------
    async getDomains(month?: string) {
        let domains = await Domain.find().sort({ createdAt: -1 });
        if (month) {
            domains = domains.filter(
                (d) => d.purchaseDate && new Date(d.purchaseDate).toISOString().slice(0, 7) === month
            );
        }
        return domains;
    },

    async getDomainSummary(month?: string) {
        const domains = await this.getDomains(month);
        // এই মাসে হওয়া রিনিউ (রিনিউয়ের তারিখ অনুযায়ী — কেনার মাস যা-ই হোক)
        const everyone: any[] = await Domain.find().select('renewals').lean();
        const ren = { renewalCount: 0, renewalRevenue: 0, renewalCost: 0, renewalProfit: 0 };
        everyone.forEach((d) =>
            (d.renewals || []).forEach((r: any) => {
                if (!r.date) return;
                if (month && new Date(r.date).toISOString().slice(0, 7) !== month) return;
                ren.renewalCount += 1;
                ren.renewalRevenue += r.sellPrice || 0;
                ren.renewalCost += r.buyPrice || 0;
                ren.renewalProfit += (r.sellPrice || 0) - (r.buyPrice || 0);
            })
        );
        const base = domains.reduce(
            (acc, d) => {
                acc.count += 1;
                acc.totalBuy += d.buyPrice || 0;
                acc.totalSell += d.sellPrice || 0;
                acc.totalProfit += d.profit || 0; // raw sell - buy (billing নির্বিশেষে)
                acc.totalClientPaid += d.clientPaid || 0;
                const renewSell = (d.renewals || []).reduce((x: number, r: any) => x + (r.sellPrice || 0), 0);
                acc.totalDue += Math.max(0, (d.sellPrice || 0) + renewSell - (d.clientPaid || 0));
                acc.revenueImpact += domainRevenueImpact(d); // মাসের লাভে আসল অবদান
                if (d.billing === 'included') acc.includedCount += 1;
                return acc;
            },
            {
                count: 0, totalBuy: 0, totalSell: 0, totalProfit: 0,
                totalClientPaid: 0, totalDue: 0, revenueImpact: 0, includedCount: 0,
            }
        );
        return { ...base, ...ren };
    },

    async createDomain(payload: any) {
        return Domain.create({
            ...payload,
            buyPrice: Number(payload.buyPrice) || 0,
            sellPrice: Number(payload.sellPrice) || 0,
            clientPaid: Number(payload.clientPaid) || 0,
            hostingGB: payload.hostingGB ? Number(payload.hostingGB) : undefined,
            purchaseDate: payload.purchaseDate ? new Date(payload.purchaseDate) : new Date(),
            expiryDate: payload.expiryDate ? new Date(payload.expiryDate) : undefined,
        });
    },

    async updateDomain(id: string, payload: any) {
        const doc = await Domain.findById(id);
        if (!doc) throw new AppError(404, 'Domain not found');
        Object.assign(doc, payload);
        if (payload.buyPrice !== undefined) doc.buyPrice = Number(payload.buyPrice) || 0;
        if (payload.sellPrice !== undefined) doc.sellPrice = Number(payload.sellPrice) || 0;
        if (payload.clientPaid !== undefined) doc.clientPaid = Number(payload.clientPaid) || 0;
        if (payload.hostingGB !== undefined) doc.hostingGB = payload.hostingGB ? Number(payload.hostingGB) : undefined;
        if (payload.purchaseDate) doc.purchaseDate = new Date(payload.purchaseDate);
        if (payload.expiryDate) doc.expiryDate = new Date(payload.expiryDate);
        await doc.save(); // pre-save: profit auto
        return doc;
    },

    async deleteDomain(id: string) {
        const doc = await Domain.findByIdAndDelete(id);
        if (!doc) throw new AppError(404, 'Domain not found');
        return doc;
    },
};

// ==================== CONTROLLER ====================
const C = {
    createRequest: catchAsync(async (req, res) => {
        const { doc, account } = await ProjectTrackerService.createRequest(req.body);
        sendResponse(res, {
            statusCode: 201,
            success: true,
            message: 'Order request submitted successfully',
            data: { id: doc._id, clientName: doc.clientName, account },
        });
    }),
    getRequests: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.getRequests();
        sendResponse(res, { statusCode: 200, success: true, message: 'Requests fetched', data: isEditor(req) ? editorProjects(data) : data });
    }),
    approveRequest: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.setRequestStatus(req.params.id, true);
        sendResponse(res, { statusCode: 200, success: true, message: 'Request approved', data: isEditor(req) ? editorProject(data) : data });
    }),
    rejectRequest: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.setRequestStatus(req.params.id, false);
        sendResponse(res, { statusCode: 200, success: true, message: 'Request rejected', data: isEditor(req) ? editorProject(data) : data });
    }),
    confirmRequest: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.confirmRequest(req.params.id, req.body);
        sendResponse(res, { statusCode: 200, success: true, message: 'Order confirmed', data });
    }),
    createProject: catchAsync(async (req, res) => {
        const editor = isEditor(req);
        const data = await ProjectTrackerService.createProject(editor ? editorProjectBody(req.body) : req.body);
        sendResponse(res, { statusCode: 201, success: true, message: 'Project created', data: editor ? editorProject(data) : data });
    }),
    getProjects: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.getProjects(
            req.query.month as string,
            req.query.status as string
        );
        sendResponse(res, { statusCode: 200, success: true, message: 'Projects fetched', data: isEditor(req) ? editorProjects(data) : data });
    }),
    updateProject: catchAsync(async (req, res) => {
        const editor = isEditor(req);
        const data = await ProjectTrackerService.updateProject(req.params.id, editor ? editorProjectBody(req.body) : req.body);
        sendResponse(res, { statusCode: 200, success: true, message: 'Project updated', data: editor ? editorProject(data) : data });
    }),
    updateSheetFields: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.updateSheetFields(req.params.id, req.body);
        sendResponse(res, { statusCode: 200, success: true, message: 'Saved', data });
    }),
    deleteProject: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.deleteProject(req.params.id);
        sendResponse(res, { statusCode: 200, success: true, message: 'Project deleted', data });
    }),
    sendReceipt: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.sendReceipt(req.params.id, req.body);
        sendResponse(res, {
            statusCode: 200,
            success: true,
            message: data.emailSent ? 'রিসিট তৈরি ও ইমেইলে পাঠানো হয়েছে' : 'রিসিট সংরক্ষণ হয়েছে (ইমেইল পাঠানো যায়নি/বন্ধ)',
            data,
        });
    }),
    getMyReceipts: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.getMyReceipts(req.user!.email);
        sendResponse(res, { statusCode: 200, success: true, message: 'Receipts fetched', data });
    }),
    getMonths: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.getMonths();
        sendResponse(res, { statusCode: 200, success: true, message: 'Months fetched', data: isEditor(req) ? editorMonths(data) : data });
    }),
    getSummary: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.getSummary(req.query.month as string);
        sendResponse(res, { statusCode: 200, success: true, message: 'Summary fetched', data });
    }),
    getDailyStats: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.getDailyStats(req.query.month as string);
        sendResponse(res, { statusCode: 200, success: true, message: 'Daily stats fetched', data });
    }),
    getExpenses: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.getExpenses(req.query.month as string);
        sendResponse(res, { statusCode: 200, success: true, message: 'Expenses fetched', data });
    }),
    createExpense: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.createExpense(req.body);
        sendResponse(res, { statusCode: 201, success: true, message: 'Expense added', data });
    }),
    updateExpense: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.updateExpense(req.params.id, req.body);
        sendResponse(res, { statusCode: 200, success: true, message: 'Expense updated', data });
    }),
    deleteExpense: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.deleteExpense(req.params.id);
        sendResponse(res, { statusCode: 200, success: true, message: 'Expense deleted', data });
    }),
    // ---- Domains ----
    getDomains: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.getDomains(req.query.month as string);
        sendResponse(res, { statusCode: 200, success: true, message: 'Domains fetched', data });
    }),
    getDomainSummary: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.getDomainSummary(req.query.month as string);
        sendResponse(res, { statusCode: 200, success: true, message: 'Domain summary', data });
    }),
    createDomain: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.createDomain(req.body);
        sendResponse(res, { statusCode: 201, success: true, message: 'Domain added', data });
    }),
    updateDomain: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.updateDomain(req.params.id, req.body);
        sendResponse(res, { statusCode: 200, success: true, message: 'Domain updated', data });
    }),
    deleteDomain: catchAsync(async (req, res) => {
        const data = await ProjectTrackerService.deleteDomain(req.params.id);
        sendResponse(res, { statusCode: 200, success: true, message: 'Domain deleted', data });
    }),
};

// ==================== ROUTES ====================
const router = express.Router();

// ---------- PUBLIC (client order form) ----------
router.post('/request', validateRequest(clientRequestValidation), C.createRequest);

// ---------- USER (authenticated, নিজের receipt) ----------
router.get('/my-receipts', authMiddleware, C.getMyReceipts);

// ---------- ADMIN + EDITOR (an editor gets the money-free view; see modules/editorAccess) ----------
router.use(authMiddleware);
const staff = authorizeRoles('admin', 'editor');

router.get('/admin/requests', staff, C.getRequests);
router.patch('/admin/requests/:id/approve', staff, C.approveRequest);
router.patch('/admin/requests/:id/reject', staff, C.rejectRequest);

router.get('/admin/months', staff, C.getMonths);

router.get('/admin/projects', staff, C.getProjects);
router.post('/admin/projects', staff, C.createProject);
router.patch('/admin/projects/:id', staff, C.updateProject);
router.patch('/admin/projects/:id/sheet', staff, C.updateSheetFields);

// ---------- ADMIN ONLY — everything registered below this line (default deny) ----------
router.use(authorizeRoles('admin'));

router.patch('/admin/requests/:id/confirm', C.confirmRequest); // sets the price
router.get('/admin/summary', C.getSummary);
router.get('/admin/daily-stats', C.getDailyStats);
router.delete('/admin/projects/:id', C.deleteProject);
router.post('/admin/projects/:id/send-receipt', C.sendReceipt);

router.get('/admin/expenses', C.getExpenses);
router.post('/admin/expenses', C.createExpense);
router.patch('/admin/expenses/:id', C.updateExpense);
router.delete('/admin/expenses/:id', C.deleteExpense);

// Domain / Hosting
router.get('/admin/domains', C.getDomains);
router.get('/admin/domains/summary', C.getDomainSummary);
router.post('/admin/domains', C.createDomain);
router.patch('/admin/domains/:id', C.updateDomain);
router.delete('/admin/domains/:id', C.deleteDomain);

export const ProjectTrackerRoutes = router;
export default ProjectTrackerService;
